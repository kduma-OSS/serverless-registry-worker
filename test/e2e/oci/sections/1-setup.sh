# 1. Setup: the deployment, credentials, sreg and the fixtures.
# shellcheck shell=bash disable=SC2329,SC2034  # the check functions run through check()

section_setup() {
  check 1.01 - "The registry answers and has oci enabled" setup_reachable ||
    [ "$PLAN" = 1 ] || harness_error "the registry is not usable; see $LOGS"
  [ "$PLAN" = 1 ] || admin_access
  check 1.03 - "Create the credentials of the run" setup_credentials ||
    [ "$PLAN" = 1 ] || harness_error "the credentials could not be created; see $LOGS"
  CHECK_TIMEOUT=2400
  check 1.04 cargo "Build sreg $E2E_SREG_VERSION from a copy of the checkout" setup_sreg ||
    [ "$PLAN" = 1 ] || harness_error "sreg could not be built; see $LOGS"
  CHECK_TIMEOUT=""
  check 1.05 - "Every credential works, for sreg too" setup_wait_credentials ||
    [ "$PLAN" = 1 ] || harness_error "the new credentials do not work; see $LOGS"
  check 1.06 - "Versions of the tools" setup_tools
  if ! wants 2 publish && ! wants 3 pull; then return 0; fi
  CHECK_TIMEOUT=900
  check 1.10 docker,buildx "Fixture builder (Buildx, docker-container driver)" setup_builder
  check 1.11 - "Fixture: a single-platform image and a rebuild of it" fixture_single
  check 1.12 - "Fixture: a multi-platform image with Buildx attestations" fixture_multi
  check 1.13 - "Fixture: an image with a layer of at least $E2E_BIG_MB MiB" fixture_big
  check 1.14 - "Fixture: images of exactly 512 and of 513 files" fixture_bulk
  check 1.15 - "Fixture: a Helm chart" fixture_chart
  check 1.16 cosign "Fixture: cosign key pairs" fixture_keys
  check 1.17 - "A local registry as the source of copies" setup_registry
  check 1.18 oras,+registry,+fix.single "Fixture: an image with an attached SBOM in the local registry" fixture_sbom
  check 1.19 oras,cosign,+registry,+keys,+fix.single "Fixture: images signed by cosign in the local registry" fixture_signed
  CHECK_TIMEOUT=""
}

setup_reachable() {
  http - GET /api/v1/version
  status 200
  put worker "$(json version)"
  note "Worker $(json version), schema $(json schemaVersion)"
  http - GET /v2/
  [ "$STATUS" != 404 ] || fail "/v2/ answers 404: add oci to ECOSYSTEMS on the deployment"
  status 401
}

# --- the admin ---------------------------------------------------------------------------------

admin_access() {
  check 1.02 - "Sign in as the admin" setup_admin ||
    harness_error "no admin access; check E2E_ADMIN_PROJECT with E2E_ADMIN_PASSWORD, or E2E_ADMIN_TOKEN"
}

setup_admin() {
  local cookie name
  if [ -n "$E2E_ADMIN_TOKEN" ]; then
    store_token admin "$E2E_ADMIN_TOKEN"
  else
    http - GET /
    if grep -q 'action="/first-run"' "$CK/b"; then
      [ "$E2E_FIRST_RUN" = 1 ] ||
        fail "the registry has no credential yet; set it up, or set E2E_FIRST_RUN=1 to create the admin $E2E_ADMIN_PROJECT (it stays)"
      setup_first_run
    fi
    printf '%s' "$E2E_ADMIN_PASSWORD" > "$CK/password"
    http - POST /login -H "Origin: $E2E_URL" --data mode=password \
      --data-urlencode "login=$E2E_ADMIN_PROJECT" --data-urlencode "password@$CK/password"
    [ "$STATUS" = 303 ] || fail "the login and password were refused ($STATUS)"
    [ "$(header location)" != /login/code ] ||
      fail "this login needs a one-time code; use E2E_ADMIN_TOKEN or a login without one"
    cookie="$(sed -n 's/^[Ss]et-[Cc]ookie: \(sreg_session=[^;]*\);.*/\1/p' "$CK/h" | head -n 1)"
    [ -n "$cookie" ] || fail "the login set no session cookie"
    secret "$cookie"
    printf 'header = "Cookie: %s"\nheader = "X-Requested-With: e2e"\n' "$cookie" > "$WORK/cred/session.curlrc"
    # An own admin credential, so that the secrets of the operator's stay as they are.
    name="$P-admin"
    [ -z "$CLEANUP" ] || name="$P-cleanup-$(date -u +%H%M%S)"
    put created 1
    api session POST /api/v2/credentials "{\"project\":\"$name\",\"roles\":[\"admin\"],\"secret\":{\"type\":\"key\"}}"
    status 201
    store_token admin "$(json token)"
  fi
  wait_credential admin
  h get "$CK/b" roles | grep -qx admin || fail "the credential does not have the admin role"
}

setup_first_run() {
  printf '%s' "$E2E_ADMIN_PASSWORD" > "$CK/password"
  http - POST /first-run -H "Origin: $E2E_URL" --data-urlencode "project=$E2E_ADMIN_PROJECT" \
    --data-urlencode "password@$CK/password" --data-urlencode "password_repeat@$CK/password"
  # The page shows the password.
  : > "$CK/b"
  [ "$STATUS" = 200 ] || fail "the first admin could not be created ($STATUS); are all settings there?"
  note "created the first admin, $E2E_ADMIN_PROJECT; it is not removed"
}

# A new credential can take up to about two minutes to be known everywhere (KV).
wait_credential() {
  local i=0
  while :; do
    http "$1" GET /api/v1/whoami
    [ "$STATUS" != 200 ] || return 0
    [ "$STATUS" = 401 ] || status 200
    i=$((i + 1))
    [ "$i" -lt 60 ] || fail "$1 is still refused after 3 minutes"
    sleep 3
  done
}

# --- the credentials of the run -------------------------------------------------------------------

grant() { printf '[{"eco":"%s","package":"%s","versions":"%s"}]' "$1" "$2" "$3"; }

create_credential() { # role roles-json lists-json
  put created 1
  api admin POST /api/v2/credentials \
    "{\"project\":\"$P-$1\",\"roles\":$2,$3,\"secret\":{\"type\":\"key\",\"scope\":$2}}"
  status 201
  store_token "$1" "$(json token)"
}

ROLES="narrow publisher reader limited nogrant deleter"
setup_credentials() {
  local all
  all="$(grant oci "$P/**" '*')"
  # Publishes only 1.x of one repository, and cannot read.
  create_credential narrow '["publish"]' "\"publish_grants\":$(grant oci "$P/app" '1.*')"
  create_credential publisher '["read","publish"]' "\"read_grants\":$all,\"publish_grants\":$all"
  create_credential reader '["read"]' "\"read_grants\":$all"
  create_credential limited '["read"]' "\"read_grants\":$(grant oci "$P/**" '1.*')"
  create_credential nogrant '["read"]' "\"read_grants\":$(grant npm "@$P/none" '*')"
  create_credential deleter '["yank","delete"]' "\"yank_grants\":$all,\"delete_grants\":$all"
}

setup_wait_credentials() {
  local role
  for role in $ROLES; do wait_credential "$role"; done
  ok sreg admin whoami
}

# --- sreg ---------------------------------------------------------------------------------------------

# The registry accepts oci only from sreg 0.7.0 on, and sreg reports the version it was compiled
# with (CARGO_PKG_VERSION). A copy with that version is built; the checkout stays as it is.
setup_sreg() {
  local cache="$HERE/.cache" copy="$HERE/.cache/sreg-src" old
  rm -rf "$copy"
  mkdir -p "$copy" "$cache/target"
  COPYFILE_DISABLE=1 tar -cf - -C "$E2E_SREG_SRC" --exclude ./target --exclude ./.git . | tar -xpf - -C "$copy" ||
    fail "the checkout could not be copied"
  put sreg.revision "$(git -C "$E2E_SREG_SRC" describe --always --dirty 2>/dev/null)"
  old="$(awk '/^\[/ { s = $0 } s == "[workspace.package]" && /^version = / { gsub(/"/, "", $3); print $3; exit }' "$copy/Cargo.toml")"
  [ -n "$old" ] || fail "no [workspace.package] version in Cargo.toml"
  if [ "$old" != "$E2E_SREG_VERSION" ]; then
    # The version of the workspace, and the one its members ask of each other.
    awk -v old="version = \"$old\"" -v new="version = \"$E2E_SREG_VERSION\"" '
      /^\[/ { s = $0 }
      (s == "[workspace.package]" && $0 == old) || (s == "[workspace.dependencies]" && /^sreg-/) {
        i = index($0, old)
        if (i > 0) $0 = substr($0, 1, i - 1) new substr($0, i + length(old))
      }
      { print }' "$copy/Cargo.toml" > "$CK/Cargo.toml" && cp "$CK/Cargo.toml" "$copy/Cargo.toml"
  fi
  (
    cd "$copy" || exit 1
    export CARGO_TARGET_DIR="$cache/target" CARGO_PROFILE_RELEASE_LTO=off CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16
    cargo build --release -p sreg-cli
  ) || fail "cargo build failed"
  same "sreg --version" "$("$SREG" --version)" "sreg $E2E_SREG_VERSION"
  put sreg.version "$E2E_SREG_VERSION"
  note "sreg $E2E_SREG_VERSION from $(val sreg.revision) (its own version is $old)"
}

setup_tools() {
  local line store
  tool_version() { # name command...
    local name="$1"
    shift
    if command -v "$1" >/dev/null 2>&1; then
      line="$("$@" 2>/dev/null | grep -i '[0-9]\.[0-9]' | head -n 1 | tr -s ' ')"
      note "$name: ${line:-present}"
    else
      note "$name: not installed"
    fi
  }
  tool_version curl curl --version
  tool_version docker docker --version
  if [ -z "$(need_problem docker)" ]; then
    store="classic"
    if docker info --format '{{json .DriverStatus}}' 2>/dev/null | grep -q 'io.containerd.snapshotter'; then store="containerd"; fi
    put docker.store "$store"
    note "docker image store: $store"
  fi
  tool_version podman podman --version
  tool_version skopeo skopeo --version
  tool_version crane crane version
  tool_version oras oras version
  tool_version helm helm version --short
  tool_version cosign cosign version
  tool_version kind kind --version
}

# --- fixtures --------------------------------------------------------------------------------------------

BUILDER="sreg-e2e"
setup_builder() {
  if ! docker buildx inspect "$BUILDER" >/dev/null 2>&1; then
    ok docker buildx create --name "$BUILDER" --driver docker-container
    put builder.created 1
  fi
  ok docker buildx inspect --bootstrap "$BUILDER"
  put builder "$BUILDER"
  put arch "$(docker version --format '{{.Server.Arch}}' 2>/dev/null)"
}

build_layout() { # name platforms provenance context
  local dir="$WORK/fix/$1"
  ok docker buildx build --builder "$BUILDER" --platform "$2" --provenance="$3" --sbom=false \
    --build-arg "BASE=$E2E_BASE_IMAGE" --output "type=oci,dest=$CK/$1.tar" "$4"
  rm -rf "$dir"
  mkdir -p "$dir"
  tar -xf "$CK/$1.tar" -C "$dir" || fail "the layout of $1 cannot be unpacked"
}
build_context() { # directory text
  mkdir -p "$1"
  echo "shared by the builds" > "$1/shared.txt"
  printf '%s\n' "$2" > "$1/app.txt"
  # The run identifies the image, so that nothing is taken from an earlier one.
  cat > "$1/Dockerfile" <<'DOCKERFILE'
ARG BASE=busybox:stable
FROM ${BASE}
COPY shared.txt /fixture/shared.txt
COPY app.txt /fixture/app.txt
CMD ["sleep", "3600"]
DOCKERFILE
}

fixture_single() {
  if has builder; then
    build_context "$CK/ctx" "$P first build"
    build_layout single "linux/$(val arch)" false "$CK/ctx"
    printf '%s\n' "$P second build" > "$CK/ctx/app.txt"
    build_layout rebuilt "linux/$(val arch)" false "$CK/ctx"
    put runnable 1
  else
    note "without Buildx the images are generated; they can be pulled, not run"
    synthetic single --layer base --layer shared --layer "$P/app-1"
    synthetic rebuilt --layer base --layer shared --layer "$P/app-2"
  fi
  put fix.single "$(h layout digest "$WORK/fix/single")"
  put fix.rebuilt "$(h layout digest "$WORK/fix/rebuilt")"
}

fixture_multi() {
  if has builder; then
    build_context "$CK/ctx" "$P multi"
    build_layout multi linux/amd64,linux/arm64 mode=max "$CK/ctx"
    h layout platforms "$WORK/fix/multi"
    h layout platforms "$WORK/fix/multi" | grep -q attestation-manifest || fail "Buildx wrote no attestations"
  else
    note "without Buildx the index is generated and has no attestations"
    synthetic multi --platforms 2 --layers 2 --seed "$P/multi"
  fi
  put fix.multi "$(h layout digest "$WORK/fix/multi")"
}

fixture_big() {
  local size
  if has builder; then
    build_context "$CK/ctx" "$P big"
    head -c "$((E2E_BIG_MB * 1048576))" /dev/urandom > "$CK/ctx/app.txt"
    build_layout big "linux/$(val arch)" false "$CK/ctx"
  else
    synthetic big --layer "$P/big" --layer-bytes "$((E2E_BIG_MB * 1048576))"
  fi
  size="$(h layout largest-layer "$WORK/fix/big")"
  size="${size#* }"
  [ "$size" -ge "$((E2E_BIG_MB * 1048576))" ] || fail "the largest layer has only $size bytes"
  put big.bytes "$size"
  put fix.big "$(h layout digest "$WORK/fix/big")"
}

fixture_bulk() {
  # 7 platforms: 7 * 71 layers, 7 configs, 7 manifests and the index; 8 platforms: 8 * 62 + 17.
  synthetic bulk --platforms 7 --layers 71 --seed "$P/bulk"
  same "files" "$(h layout files "$WORK/fix/bulk")" 512
  synthetic bulk-over --platforms 8 --layers 62 --seed "$P/over"
  same "files" "$(h layout files "$WORK/fix/bulk-over")" 513
  put fix.bulk "$(h layout digest "$WORK/fix/bulk")"
}

fixture_chart() {
  local dir="$WORK/fix/e2e-hello"
  mkdir -p "$dir/templates"
  cat > "$dir/Chart.yaml" <<CHART
apiVersion: v2
name: e2e-hello
description: Chart of the end-to-end run $P
type: application
version: 0.1.0
appVersion: "1.0"
CHART
  cat > "$dir/templates/configmap.yaml" <<'TEMPLATE'
apiVersion: v1
kind: ConfigMap
metadata:
  name: {{ .Release.Name }}-hello
data:
  greeting: hello
TEMPLATE
  if command -v helm >/dev/null 2>&1; then
    ok helm package "$dir" -d "$WORK/fix"
    put fix.chart "$WORK/fix/e2e-hello-0.1.0.tgz"
  else
    note "without helm the directory of the chart is published"
    put fix.chart "$dir"
  fi
}

fixture_keys() {
  local name
  for name in good wrong; do
    mkdir -p "$WORK/fix/keys-$name"
    ( cd "$WORK/fix/keys-$name" && COSIGN_PASSWORD="" cosign generate-key-pair ) || fail "cosign generate-key-pair failed"
  done
  put keys 1
}

# registry:2 in Docker, or the registry built into crane.
setup_registry() {
  local i=0
  LOCAL="localhost:$E2E_REGISTRY_PORT"
  if curl -s -o /dev/null --max-time 3 "http://$LOCAL/"; then
    fail "something already listens on port $E2E_REGISTRY_PORT; set E2E_REGISTRY_PORT"
  fi
  if [ -z "$(need_problem docker)" ]; then
    ok docker run -d --name "$P-registry" -p "127.0.0.1:$E2E_REGISTRY_PORT:5000" registry:2
    put registry.container "$P-registry"
  elif command -v crane >/dev/null 2>&1; then
    note "without Docker the source is 'crane registry serve'"
    nohup crane registry serve --address "127.0.0.1:$E2E_REGISTRY_PORT" > /dev/null 2>&1 &
    put registry.pid "$!"
  else
    skip "needs Docker or crane"
  fi
  while ! curl -fsS -o /dev/null --max-time 3 "http://$LOCAL/v2/" 2>/dev/null; do
    i=$((i + 1))
    [ "$i" -lt 30 ] || fail "the local registry did not start"
    sleep 1
  done
  put registry "$LOCAL"
}

# Copies the single image to a repository of the local registry, under the tag 1.0.0.
seed_local() {
  ok oras copy --from-oci-layout "$WORK/fix/single@$(val fix.single)" --to-plain-http "$(val registry)/$1:1.0.0"
}

fixture_sbom() {
  local ref
  ref="$(val registry)/sbom"
  seed_local sbom
  printf '{"note":"SBOM of %s"}\n' "$P" > "$WORK/fix/sbom.json"
  ( cd "$WORK/fix" && oras attach --plain-http --artifact-type application/vnd.example.sbom+json \
      "$ref@$(val fix.single)" sbom.json:application/json ) || fail "oras attach failed"
  put local.sbom 1
}

# cosign 2, 3 and 4 differ in the flags for signing with a key alone.
cosign_sign() { # reference option...
  local ref="$1" key="$WORK/fix/keys-good/cosign.key" flags
  shift
  export COSIGN_PASSWORD="" COSIGN_EXPERIMENTAL=1
  for flags in "--new-bundle-format=false --use-signing-config=false" "--new-bundle-format=false" ""; do
    # shellcheck disable=SC2086  # a fixed list of flags
    if cosign sign --yes --key "$key" --tlog-upload=false $flags "$@" "$ref"; then return 0; fi
  done
  return 1
}

fixture_signed() {
  local digest registry
  digest="$(val fix.single)"
  registry="$(val registry)"
  # One repository per kind, so that each verification can only use the signature it is about.
  seed_local legacy
  cosign_sign "$registry/legacy@$digest" || fail "cosign could not write a legacy signature"
  put local.legacy 1
  seed_local oci11
  if cosign_sign "$registry/oci11@$digest" --registry-referrers-mode=oci-1-1; then put local.oci11 1
  else note "this cosign does not write OCI 1.1 signatures"; fi
  if cosign signing-config create --no-default-rekor --out "$CK/signing.json" 2>/dev/null || cosign signing-config create --out "$CK/signing.json"; then
    seed_local bundle
    if COSIGN_PASSWORD="" cosign sign --yes --key "$WORK/fix/keys-good/cosign.key" \
      --signing-config "$CK/signing.json" "$registry/bundle@$digest"; then put local.bundle 1; fi
  fi
  has local.bundle || note "this cosign does not write signature bundles without a transparency log"
}

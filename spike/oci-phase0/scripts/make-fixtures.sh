#!/usr/bin/env bash
# Builds the test inputs of the OCI phase 0 spike as OCI image layouts under
# spike/oci-phase0/fixtures/ (gitignored).
#
#   scripts/make-fixtures.sh [--only single,multi,big,signed,chart] [--clean]
#
#   single  one linux/amd64 image, no attestations (a plain image manifest)
#   multi   linux/amd64 + linux/arm64 with the default Buildx provenance attestations
#   big     one image with a large random layer, for interrupted pulls (FIXTURE_BIG_MB, 0 = skip)
#   signed  optional, needs oras and cosign: the single image in a temporary local registry:2,
#           signed with cosign (legacy tag and, when supported, OCI 1.1 referrer) plus an
#           artifact attached with `oras attach`, exported with its referrers
#   chart   optional, needs helm and one of oras / skopeo / crane: a tiny Helm chart
#
# Environment: FIXTURE_BASE (default busybox:stable), FIXTURE_BIG_MB (default 64),
# FIXTURE_REGISTRY_PORT (default 5055).
# Needs Docker with Buildx (Docker Desktop or OrbStack). Works with bash 3.2 and BSD tools.
set -u

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SPIKE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
FIX="$SPIKE_DIR/fixtures"
BUILDER="sreg-oci-spike"
REGISTRY_NAME="sreg-oci-spike-registry"
BASE="${FIXTURE_BASE:-busybox:stable}"
BIG_MB="${FIXTURE_BIG_MB:-64}"
PORT="${FIXTURE_REGISTRY_PORT:-5055}"
LOCAL="localhost:$PORT"

ONLY=""
CLEAN=0
while [ $# -gt 0 ]; do
  case "$1" in
    --only) ONLY="${2:-}"; shift 2 ;;
    --clean) CLEAN=1; shift ;;
    -h|--help) sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
done

want() {
  [ -z "$ONLY" ] && return 0
  case ",$ONLY," in *",$1,"*) return 0 ;; esac
  return 1
}
have() { command -v "$1" >/dev/null 2>&1; }
log() { printf '\n== %s\n' "$*"; }

if [ "$CLEAN" = 1 ]; then
  rm -rf "$FIX"
  docker rm -f "$REGISTRY_NAME" >/dev/null 2>&1
  docker buildx rm "$BUILDER" >/dev/null 2>&1
  echo "removed $FIX, the builder $BUILDER and the registry container"
  exit 0
fi

if ! have docker || ! docker info >/dev/null 2>&1; then
  echo "docker is not running; start Docker Desktop or OrbStack" >&2
  exit 2
fi
if ! docker buildx version >/dev/null 2>&1; then
  echo "docker buildx is required" >&2
  exit 2
fi

TMP="$(mktemp -d "${TMPDIR:-/tmp}/sreg-oci-fixtures.XXXXXX")"
REGISTRY_STARTED=0
# shellcheck disable=SC2329  # invoked by the EXIT trap
cleanup() {
  if [ "$REGISTRY_STARTED" = 1 ]; then docker rm -f "$REGISTRY_NAME" >/dev/null 2>&1; fi
  rm -rf "$TMP"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
mkdir -p "$FIX"

BUILT=""
FAILED=""
SKIPPED=""
done_ok() { BUILT="$BUILT $1"; }
done_fail() { FAILED="$FAILED $1"; echo "FAILED: $1" >&2; }
done_skip() { SKIPPED="$SKIPPED $1"; echo "skipped $1: $2"; }

# The docker driver cannot export multi-platform OCI archives; a docker-container builder can.
ensure_builder() {
  if ! docker buildx inspect "$BUILDER" >/dev/null 2>&1; then
    docker buildx create --name "$BUILDER" --driver docker-container >/dev/null || return 1
  fi
}

# build_layout NAME PLATFORMS PROVENANCE CONTEXT
build_layout() {
  local name="$1" platforms="$2" provenance="$3" context="$4"
  rm -rf "${FIX:?}/$name" "$TMP/$name.tar"
  docker buildx build --builder "$BUILDER" --platform "$platforms" --provenance="$provenance" --sbom=false \
    --build-arg "BASE=$BASE" -t "$name:latest" --output "type=oci,dest=$TMP/$name.tar" "$context" || return 1
  mkdir -p "$FIX/$name"
  tar -xf "$TMP/$name.tar" -C "$FIX/$name" || return 1
  rm -f "$TMP/$name.tar"
  [ -f "$FIX/$name/index.json" ]
}

make_context() { # dir text
  mkdir -p "$1"
  printf '%s\n' "$2" > "$1/hello.txt"
  cat > "$1/Dockerfile" <<'DOCKERFILE'
ARG BASE=busybox:stable
FROM ${BASE}
COPY . /fixture/
CMD ["sleep", "3600"]
DOCKERFILE
}

if want single || want multi || want big; then
  log "builder $BUILDER"
  ensure_builder || { echo "could not create the buildx builder" >&2; exit 2; }
fi

if want single; then
  log "single: linux/amd64, no attestations"
  make_context "$TMP/ctx-single" "sreg oci spike: single-arch fixture"
  if build_layout single linux/amd64 false "$TMP/ctx-single"; then done_ok single; else done_fail single; fi
fi

if want multi; then
  log "multi: linux/amd64 + linux/arm64, default provenance attestations"
  make_context "$TMP/ctx-multi" "sreg oci spike: multi-arch fixture"
  if build_layout multi linux/amd64,linux/arm64 true "$TMP/ctx-multi"; then done_ok multi; else done_fail multi; fi
fi

if want big; then
  if [ "$BIG_MB" -gt 0 ] 2>/dev/null; then
    log "big: one random layer of $BIG_MB MiB"
    make_context "$TMP/ctx-big" "sreg oci spike: big-layer fixture"
    head -c "$((BIG_MB * 1048576))" /dev/urandom > "$TMP/ctx-big/big.bin"
    if build_layout big linux/amd64 false "$TMP/ctx-big"; then done_ok big; else done_fail big; fi
    rm -rf "$TMP/ctx-big"
  else
    done_skip big "FIXTURE_BIG_MB=0"
  fi
fi

start_registry() {
  [ "$REGISTRY_STARTED" = 1 ] && return 0
  docker rm -f "$REGISTRY_NAME" >/dev/null 2>&1
  docker run -d --name "$REGISTRY_NAME" -p "127.0.0.1:$PORT:5000" registry:2 >/dev/null || return 1
  REGISTRY_STARTED=1
  local i=0
  while [ "$i" -lt 30 ]; do
    if curl -fsS "http://$LOCAL/v2/" >/dev/null 2>&1; then return 0; fi
    i=$((i + 1))
    sleep 1
  done
  echo "the local registry did not come up on $LOCAL" >&2
  return 1
}

make_signed() {
  [ -f "$FIX/single/index.json" ] || { echo "the signed fixture needs fixtures/single; build it first" >&2; return 1; }
  start_registry || return 1
  local ref="$LOCAL/signed" digest tag
  oras copy --from-oci-layout "$FIX/single:latest" --to-plain-http "$ref:latest" || return 1
  digest="$(oras resolve --plain-http "$ref:latest")" || return 1
  echo "image digest: $digest"

  # A throw-away key pair with an empty password; cosign.pub is what clients.sh verifies with.
  if [ ! -f "$FIX/cosign.key" ]; then
    ( cd "$FIX" && COSIGN_PASSWORD="" cosign generate-key-pair ) || return 1
  fi
  # Legacy layout: the signature is the tag sha256-<hex>.sig. Flags differ between cosign 2 and 3.
  if COSIGN_PASSWORD="" cosign sign --yes --key "$FIX/cosign.key" --tlog-upload=false "$ref@$digest" ||
     COSIGN_PASSWORD="" cosign sign --yes --key "$FIX/cosign.key" --tlog-upload=false \
       --new-bundle-format=false --use-signing-config=false "$ref@$digest"; then
    echo "cosign: legacy signature written"
  else
    echo "warning: cosign could not write a legacy signature; check 'cosign sign --help' for this version" >&2
  fi
  # OCI 1.1 layout: the signature is a referrer (manifest with a subject). Best effort.
  if COSIGN_PASSWORD="" COSIGN_EXPERIMENTAL=1 cosign sign --yes --key "$FIX/cosign.key" --tlog-upload=false \
       --registry-referrers-mode=oci-1-1 "$ref@$digest"; then
    echo "cosign: OCI 1.1 referrer signature written"
  else
    echo "warning: this cosign did not write an OCI 1.1 referrer signature (optional)" >&2
  fi
  # An OCI 1.1 referrer that does not depend on the cosign version.
  echo '{"note":"example SBOM of the sreg oci spike"}' > "$TMP/sbom.json"
  ( cd "$TMP" && oras attach --plain-http --artifact-type application/vnd.example.sbom+json \
      "$ref@$digest" sbom.json:application/json ) || return 1

  rm -rf "$FIX/signed"
  oras copy -r --from-plain-http "$ref:latest" --to-oci-layout "$FIX/signed:latest" || return 1
  # Legacy cosign tags carry no subject, so `oras copy -r` does not follow them.
  for tag in $(oras repo tags --plain-http "$ref"); do
    case "$tag" in
      sha256-*.sig|sha256-*.att|sha256-*.sbom)
        oras copy --from-plain-http "$ref:$tag" --to-oci-layout "$FIX/signed:$tag" || return 1 ;;
    esac
  done
  [ -f "$FIX/signed/index.json" ]
}

if want signed; then
  if have oras && have cosign; then
    log "signed: cosign + oras through a temporary registry:2 on $LOCAL"
    if make_signed; then done_ok signed; else done_fail signed; fi
  else
    done_skip signed "needs oras and cosign (brew install oras cosign)"
  fi
fi

export_to_layout() { # local-ref dir tag
  rm -rf "$2"
  if have oras; then oras copy --from-plain-http "$1" --to-oci-layout "$2:$3"
  elif have skopeo; then skopeo copy --src-tls-verify=false "docker://$1" "oci:$2:$3"
  elif have crane; then crane pull --insecure --format oci "$1" "$2"
  else return 1; fi
}

make_chart() {
  start_registry || return 1
  mkdir -p "$TMP/hello/templates"
  cat > "$TMP/hello/Chart.yaml" <<'CHART'
apiVersion: v2
name: hello
description: Tiny chart of the sreg OCI spike
type: application
version: 0.1.0
appVersion: "1.0"
CHART
  cat > "$TMP/hello/templates/configmap.yaml" <<'TEMPLATE'
apiVersion: v1
kind: ConfigMap
metadata:
  name: {{ .Release.Name }}-hello
data:
  greeting: hello
TEMPLATE
  helm package "$TMP/hello" -d "$TMP" || return 1
  helm push "$TMP/hello-0.1.0.tgz" "oci://$LOCAL/charts" --plain-http || return 1
  export_to_layout "$LOCAL/charts/hello:0.1.0" "$FIX/chart" 0.1.0 || return 1
  [ -f "$FIX/chart/index.json" ]
}

if want chart; then
  if have helm && { have oras || have skopeo || have crane; }; then
    log "chart: helm package + push through a temporary registry:2 on $LOCAL"
    if make_chart; then done_ok chart; else done_fail chart; fi
  else
    done_skip chart "needs helm and one of oras, skopeo, crane"
  fi
fi

log "summary"
echo "built:  ${BUILT:- none}"
echo "skipped:${SKIPPED:- none}"
echo "failed: ${FAILED:- none}"
echo
echo "Seed what was built (from the repository root):"
for name in $BUILT; do
  case "$name" in
    single) echo "  node spike/oci-phase0/scripts/seed.mjs spike/oci-phase0/fixtures/single spike/single --tag latest" ;;
    multi)  echo "  node spike/oci-phase0/scripts/seed.mjs spike/oci-phase0/fixtures/multi  spike/multi  --tag latest" ;;
    big)    echo "  node spike/oci-phase0/scripts/seed.mjs spike/oci-phase0/fixtures/big    spike/big    --tag latest" ;;
    signed) echo "  node spike/oci-phase0/scripts/seed.mjs spike/oci-phase0/fixtures/signed spike/signed --tag latest" ;;
    chart)  echo "  node spike/oci-phase0/scripts/seed.mjs spike/oci-phase0/fixtures/chart  spike/charts/hello --tag 0.1.0" ;;
  esac
done
case " $FAILED " in *" single "*|*" multi "*) exit 1 ;; esac
exit 0

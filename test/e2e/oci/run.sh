#!/usr/bin/env bash
# End-to-end checks of the OCI module against a real deployment. See README.md.
#
#   run.sh                     run every section that applies
#   run.sh --plan              print the sections and checks; contacts nothing
#   run.sh --only 2,pull       only these sections (setup and teardown always run)
#   run.sh --skip concurrency  everything but these
#   run.sh --lab               against a throw-away registry on this machine (wrangler dev)
#   run.sh --cleanup PREFIX    remove what an earlier run (e2e-<timestamp>) left behind
#
# Configuration comes from the environment or from .env next to this file. The exit code is 0
# also when checks fail: they are findings, listed at the end and in results/. It is 2 when the
# harness itself could not work, and 130 when it was interrupted.
#
# Works with bash 3.2 and BSD tools (macOS) and on Linux.
# shellcheck source-path=SCRIPTDIR
set -u
exec < /dev/null

HERE="$(cd "$(dirname "$0")" && pwd)"
HELPER="$HERE/helper.mjs"
PLAN=0
LAB=0
CLEANUP=""
OPT_ONLY=""
OPT_SKIP=""

usage() { sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'; }
while [ $# -gt 0 ]; do
  case "$1" in
    --plan) PLAN=1; shift ;;
    --lab) LAB=1; shift ;;
    --only|--skip|--cleanup)
      if [ -z "${2:-}" ]; then echo "harness error: $1 needs a value" >&2; exit 2; fi
      case "$1" in
        --only) OPT_ONLY="$2" ;;
        --skip) OPT_SKIP="$2" ;;
        --cleanup) CLEANUP="$2" ;;
      esac
      shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "harness error: unknown option $1" >&2; usage >&2; exit 2 ;;
  esac
done

# shellcheck source=lib.sh
. "$HERE/lib.sh"
# shellcheck source=lab/lab.sh
. "$HERE/lab/lab.sh"
# shellcheck source=sections/1-setup.sh
. "$HERE/sections/1-setup.sh"
# shellcheck source=sections/2-publish.sh
. "$HERE/sections/2-publish.sh"
# shellcheck source=sections/3-pull.sh
. "$HERE/sections/3-pull.sh"
# shellcheck source=sections/4-protocol.sh
. "$HERE/sections/4-protocol.sh"
# shellcheck source=sections/5-grants.sh
. "$HERE/sections/5-grants.sh"
# shellcheck source=sections/6-lifecycle.sh
. "$HERE/sections/6-lifecycle.sh"
# shellcheck source=sections/7-concurrency.sh
. "$HERE/sections/7-concurrency.sh"
# shellcheck source=sections/8-scale.sh
. "$HERE/sections/8-scale.sh"
# shellcheck source=sections/9-restore.sh
. "$HERE/sections/9-restore.sh"
# shellcheck source=sections/10-teardown.sh
. "$HERE/sections/10-teardown.sh"

load_env "$HERE/.env"
set_defaults
[ -n "$OPT_ONLY" ] && E2E_ONLY="$OPT_ONLY"
[ -n "$OPT_SKIP" ] && E2E_SKIP="$OPT_SKIP"
check_filters

if [ "$PLAN" = 1 ]; then
  P="e2e-<timestamp>"
  WORK="<tmp>"
  section 1 setup "Setup" section_setup
  run_sections
  section 10 teardown "Teardown" section_teardown
  exit 0
fi

if [ "$LAB" = 1 ]; then
  [ -z "$CLEANUP" ] || harness_error "--lab leaves nothing to clean up"
  lab_config
fi
check_config
start_run
if [ "$LAB" = 1 ]; then lab_start; fi
if [ -n "$CLEANUP" ]; then
  case "$CLEANUP" in
    e2e-[0-9]*) ;;
    *) harness_error "--cleanup takes the prefix of a run, e2e-<timestamp>" ;;
  esac
  case "$CLEANUP" in
    *[!a-z0-9-]*) harness_error "--cleanup takes the prefix of a run, e2e-<timestamp>" ;;
  esac
  P="$CLEANUP"
  E2E_KEEP=0
  say "removing what is left of $P from $HOST"
  admin_access
  exit 0 # the EXIT trap runs the teardown
fi

section 1 setup "Setup" section_setup
run_sections
finish_run
exit 0

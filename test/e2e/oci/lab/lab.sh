# run.sh --lab: a throw-away registry on this machine, the real Worker under `wrangler dev`.
# shellcheck shell=bash disable=SC2034  # the variables are the configuration of the harness

LAB_ROOT="$HERE/../../.."
LAB_PID=""

# Replaces what .env says about the deployment.
lab_config() {
  check_number E2E_LAB_PORT "$E2E_LAB_PORT"
  E2E_URL="http://localhost:$E2E_LAB_PORT"
  E2E_ADMIN_TOKEN=""
  E2E_ADMIN_PROJECT="lab-admin"
  E2E_ADMIN_PASSWORD="$(lab_random)"
  E2E_FIRST_RUN=1
  E2E_KEEP=0
  E2E_TAIL_WORKER=""
  # Never the bucket that .env names.
  E2E_S3_ENDPOINT="$E2E_URL/__s3"
  E2E_S3_BUCKET="serverless-registry"
  E2E_S3_ACCESS_KEY_ID="lab"
  E2E_S3_SECRET_ACCESS_KEY="lab"
}

lab_random() { node -e 'process.stdout.write(require("node:crypto").randomBytes(24).toString("hex"))'; }

lab_start() {
  local i=0
  [ -x "$LAB_ROOT/node_modules/.bin/wrangler" ] || harness_error "--lab needs wrangler: run npm install in the repository"
  if curl -s -o /dev/null --max-time 3 "$E2E_URL/"; then
    harness_error "something already listens on port $E2E_LAB_PORT; set E2E_LAB_PORT"
  fi
  # A process group of its own: Ctrl-C must not stop the registry before the teardown.
  set -m
  (
    set +m
    cd "$HERE/lab" || exit 1
    export WRANGLER_SEND_METRICS=false CI=1
    exec "$LAB_ROOT/node_modules/.bin/wrangler" dev --config wrangler.json --ip 127.0.0.1 --port "$E2E_LAB_PORT" \
      --persist-to "$WORK/lab" --var "PUBLIC_URL:$E2E_URL" --var "S3_ENDPOINT:$E2E_URL/__s3" \
      --var "S3_ACCESS_KEY_ID:lab" --var "S3_SECRET_ACCESS_KEY:lab" --var "SESSION_SECRET:$(lab_random)" \
      --var "CHECK_UPDATES:false" --var "ECOSYSTEMS:composer,npm,cargo,generic,nuget,swift,maven,oci"
  ) > "$WORK/lab.log" 2>&1 &
  LAB_PID=$!
  set +m
  while ! curl -fsS -o /dev/null --max-time 5 "$E2E_URL/api/v1/version" 2>/dev/null; do
    i=$((i + 1))
    if [ "$i" -ge 60 ] || ! kill -0 "$LAB_PID" 2>/dev/null; then
      tail -n 20 "$WORK/lab.log" >&2
      harness_error "wrangler dev did not start"
    fi
    sleep 1
  done
  say "lab: the Worker of this checkout under wrangler dev; its storage is not R2"
}

lab_stop() {
  [ -n "$LAB_PID" ] || return 0
  scrub < "$WORK/lab.log" > "$LOGS/lab.log"
  kill -TERM -- "-$LAB_PID" 2>/dev/null
  wait "$LAB_PID" 2>/dev/null
  kill -KILL -- "-$LAB_PID" 2>/dev/null
  LAB_PID=""
}

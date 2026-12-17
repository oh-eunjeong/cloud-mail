#!/usr/bin/env bash
set -euo pipefail

cd mail-worker
template=wrangler.owner-production.jsonc
account=${CLOUDFLARE_ACCOUNT_ID:-}
bucket=$(jq -er '.r2_buckets[0].bucket_name' "$template")
confirmed_prior=bbf64f2d-aef0-4cd6-a466-c333087d2ab7

# Match authenticated resource IDs to the release pins without publishing the IDs.
fingerprint() { printf '%s' "$1" | shasum -a 256 | cut -d' ' -f1; }
[[ "$(fingerprint "$account")" == c3b1cd32c008f84e40060fc0f1949ba029e82744a32679610dc867b654619c64 ]] || {
  echo 'The existing Actions credential is missing its pinned owner account ID.'
  exit 1
}
[[ -n "${CLOUDFLARE_API_TOKEN:-}" || ( -n "${CLOUDFLARE_API_KEY:-}" && -n "${CLOUDFLARE_EMAIL:-}" ) ]] || {
  echo 'The existing Actions Cloudflare credential is unavailable.'
  exit 1
}

umask 077
evidence=$(mktemp -d)
trap 'rm -rf "$evidence"' EXIT
config="$evidence/lookup.json"
jq -n --arg account "$account" '{name:"cloud-mail",account_id:$account}' >"$config"
wrangler() { pnpm exec wrangler "$@" --config "$config"; }

wrangler_json() {
  local step=$1 status
  shift
  if wrangler "$@" >"$evidence/$step.out" 2>"$evidence/$step.err"; then
    if ! jq -es 'length == 1 and (.[0] | type == "object" or type == "array")' "$evidence/$step.out" >/dev/null 2>&1; then
      printf '%s: Wrangler stdout is not one JSON object or array\n' "$step" >&2
      return 1
    fi
    cat "$evidence/$step.out"
  else
    status=$?
    printf '%s: Wrangler failed (exit %s)\n' "$step" "$status" >&2
    grep -Eo 'HTTP [45][0-9]{2}|\[code: [0-9]+\]' "$evidence/$step.err" >&2 || :
    return "$status"
  fi
}

serving_version() {
  wrangler_json deployment-status deployments status --json | jq -er '
    select(.versions | length == 1) | .versions[0] |
    select(.percentage == 100) | .version_id'
}

verify_bindings() {
  jq -e --arg database "$database" --arg namespace "$namespace" --arg bucket "$bucket" '
    (.resources.bindings | INDEX(.name)) as $b |
    $b.db.type == "d1" and $b.db.database_id == $database and
    $b.kv.type == "kv_namespace" and ($b.kv.namespace_id // $b.kv.id) == $namespace and
    $b.r2.type == "r2_bucket" and $b.r2.bucket_name == $bucket and
    $b.assets.type == "assets" and $b.admin.type == "secret_text" and
    $b.jwt_secret.type == "secret_text" and $b.domain.type == "json" and
    $b.orm_log.type == "json" and
    ($b | keys) == ["admin","assets","db","domain","jwt_secret","kv","orm_log","r2"]' "$1" >/dev/null
}

active=$(serving_version)
wrangler_json active-version versions view "$active" --json >"$evidence/active.json"
database=$(jq -er '.resources.bindings[] | select(.name == "db") | .database_id' "$evidence/active.json")
namespace=$(jq -er '.resources.bindings[] | select(.name == "kv") | (.namespace_id // .id)' "$evidence/active.json")
[[ "$(fingerprint "$database")" == deff2eb8e58d00578de6a622652ce556f8b291410fe83ec6471d4718bf5ae42a ]]
[[ "$(fingerprint "$namespace")" == 1a7f463c3550ec6112f21b0c12e09043738f8d3c9735bc38a906842b11f51046 ]]
verify_bindings "$evidence/active.json"
config="$evidence/production.json"
jq --arg root "$PWD" --arg account "$account" --arg database "$database" --arg namespace "$namespace" '
  .account_id = $account | .d1_databases[0].database_id = $database |
  .kv_namespaces[0].id = $namespace | .main = ($root + "/src/index.js") |
  .assets.directory = ($root + "/dist")' "$template" >"$config"
query="SELECT EXISTS(SELECT 1 FROM pragma_table_info('setting') WHERE name='auto_refresh_time') AS legacy_refresh"
wrangler_json d1-schema d1 execute db --remote --json --command "$query" >"$evidence/schema.json"
jq -e '.[0].results[0].legacy_refresh == 1' "$evidence/schema.json" >/dev/null || {
  echo 'd1-schema: the pinned database did not report the legacy refresh column'
  exit 1
}
wrangler versions deploy "$active@100%" --dry-run --yes
printf 'Owner Cloudflare preflight passed for active rollback version %s\n' "$active"

if [[ "${PUBLISH:-false}" != true ]]; then
  if [[ "${GITHUB_REF:-}" == refs/heads/integration/cloud-mail-original-item166 ]]; then
    [[ "$active" == "$confirmed_prior" ||
      "$(jq -r '.annotations["workers/tag"] // ""' "$evidence/active.json")" == "git-$GITHUB_SHA" ]]
  fi
  exit 0
fi

[[ "${GITHUB_EVENT_NAME:-}" == workflow_dispatch ]]
[[ "${GITHUB_REF:-}" == refs/heads/integration/cloud-mail-original-item166 ]]
[[ "${EXPECTED_COMMIT:-}" == "$GITHUB_SHA" && "$(git rev-parse HEAD)" == "$GITHUB_SHA" ]]
[[ "${ROLLBACK_VERSION:-}" == "$active" ]]

wrangler versions upload --tag "git-$GITHUB_SHA" --message "Cloud Mail compatible $GITHUB_SHA" --keep-vars >"$evidence/upload.log" 2>&1 || {
    echo 'Version upload failed. Inspect the Cloudflare release before retrying.'
    exit 1
  }
candidate=$(awk -F ': ' '/^Worker Version ID:/{print $2}' "$evidence/upload.log")
[[ "$candidate" =~ ^[0-9a-f-]{36}$ ]]
printf 'Uploaded candidate version %s\n' "$candidate"
wrangler_json candidate-version versions view "$candidate" --json >"$evidence/candidate.json"
verify_bindings "$evidence/candidate.json"
jq -e -n --slurpfile prior "$evidence/active.json" --slurpfile next "$evidence/candidate.json" --arg tag "git-$GITHUB_SHA" '
    def persisted: .resources.bindings | map(select(.type != "assets")) | sort_by(.name);
    ($prior[0] | persisted) == ($next[0] | persisted) and
    $next[0].annotations["workers/tag"] == $tag' >/dev/null

[[ "$(serving_version)" == "$active" ]]
wrangler versions deploy "$candidate@100%" --dry-run --yes
wrangler versions deploy "$candidate@100%" --message "Cloud Mail compatible $GITHUB_SHA" --yes
[[ "$(serving_version)" == "$candidate" ]]
wrangler_json final-deployment deployments status --json | jq '{id,created_on,versions}'

asset=$(node -e 'const fs = require("node:fs"); const html = fs.readFileSync("dist/index.html", "utf8"); process.stdout.write(html.match(/<script[^>]+src="(\/assets\/[^"]+\.js)"/)[1])')
for attempt in 1 2 3 4; do
  if curl -fsS --compressed --max-time 20 "https://mail.fudan.qzz.io/?release=$GITHUB_SHA" -o "$evidence/index.html" &&
    grep -Fq "$asset" "$evidence/index.html" &&
    curl -fsS --compressed --max-time 20 "https://mail.fudan.qzz.io$asset" -o "$evidence/live.js" &&
    cmp "dist$asset" "$evidence/live.js" &&
    [[ "$(curl -sS --max-time 15 -o "$evidence/realtime" -w '%{http_code}' https://mail.fudan.qzz.io/realtime)" == 426 ]] &&
    grep -Fxq 'Expected WebSocket upgrade' "$evidence/realtime"; then
    printf 'Live assets match %s and the realtime endpoint returned 426. Rollback version %s.\n' "$GITHUB_SHA" "$active"
    exit 0
  fi
  sleep 3
done
printf 'Live smoke did not pass. Active candidate %s, pinned rollback %s.\n' "$candidate" "$active"
exit 1

#!/usr/bin/env bash
# Shared only by the two manually dispatched fixtures. Never echo credentials or whole worker responses.
set +x
set -euo pipefail
pool=jive-compute-test
# Resolve only the two reviewed references to a single named pool. Never choose by account order.
connection=$(jq -er --arg pool "$pool" '
  .jive.organization | select(.name == "jive-sh") |
  [.resources[] | select(.resource == "machines" and (.workflow == "computeCheck" or .workflow == "computeMountCheck"))] as $refs |
  select(($refs | map(.workflow) | sort) == ["computeCheck","computeMountCheck"] and
    all($refs[]; .name == "computeCheckWorkers" and .type == "worker" and .provider == "compute")) |
  [.namedResources[] | select(.name == "computeCheckWorkers")] | select(length == 1) | .[0] |
  select(.provider == "compute" and .type == "worker" and .instance == $pool) | .connection |
  select(test("^computeDigitalOcean:[a-z0-9]+$"))' package.json)
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_REPOSITORY:-} == jive-sh/organization &&
   ${GITHUB_REPOSITORY_ID:-} == 1477074706 && ${GITHUB_REF:-} == refs/heads/main &&
   ${GITHUB_EVENT_NAME:-} == workflow_dispatch && ${GITHUB_SHA:-} =~ ^[0-9a-f]{40}$ &&
   ${GITHUB_RUN_ID:-} =~ ^[0-9]+$ && ${GITHUB_RUN_ATTEMPT:-} =~ ^[0-9]+$ &&
   ${COMPUTE_CHECK_APPROVED:-} == "$pool" && ${CONVEX_DEPLOY_KEY:-} == prod:fiery-rat-314\|* &&
   ${ACTIONS_ID_TOKEN_REQUEST_URL:-} == https://*.actions.githubusercontent.com/* &&
   -n ${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-} ]] || exit 1
holder=repository:$GITHUB_REPOSITORY_ID
convex() { timeout -k 5s 35s node_modules/.bin/convex run "$@"; }

post() {
  local jwt
  jwt=$(curl -fsS --max-time 15 -H "Authorization: Bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" \
    "${ACTIONS_ID_TOKEN_REQUEST_URL}&audience=jive-organization%3Ajive-sh" | jq -er '.value | select(type == "string" and length > 0)') || return 1
  curl -fsS --max-time 60 -H "Authorization: Bearer $jwt" -H 'Content-Type: application/json' \
    --data "$2" "https://fiery-rat-314.convex.site/ci/$1"
}
# Check the mounted component, independently of the app's expected pool or CI inputs.
verifyScope() {
  convex --component computeDigitalOcean --inline-query '
    return process.env["WORKER_SCOPED_POOL"] === "jive-compute-test" &&
      process.env["WORKER_REPORT_URL"] === "https://fiery-rat-314.convex.site/connectors/compute/digitalocean/worker-report"' |
    jq -e '. == true' >/dev/null
}

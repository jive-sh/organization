#!/usr/bin/env bash
# Shared by the two manually dispatched checks, the readback and the compute check. Never echo credentials or whole
# worker responses.
set +x
set -euo pipefail
pool=jive-compute-test
# Resolve only the one reviewed reference to a single named pool. Never choose by account order.
connection=$(jq -er --arg pool "$pool" '
  .jive.organization | select(.name == "jive-sh") |
  [.resources[] | select(.resource == "machines")] as $refs |
  select(($refs | map(.workflow)) == ["computeCheck"] and
    all($refs[]; .name == "computeCheckWorkers" and (keys | sort) == ["name","resource","workflow"])) |
  [.namedResources[] | select(.name == "computeCheckWorkers")] | select(length == 1) | .[0] |
  select(.provider == "compute" and .resourceType == "worker" and .id == $pool) | .connector |
  select(test("^digitalocean\\.[a-z0-9]+$")) | "computeDigitalOcean:" + ltrimstr("digitalocean.")' package.json)
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_REPOSITORY:-} == jive-sh/organization &&
   ${GITHUB_REPOSITORY_ID:-} == 1477074706 && ${GITHUB_REF:-} == refs/heads/main &&
   ${GITHUB_EVENT_NAME:-} == workflow_dispatch && ${GITHUB_SHA:-} =~ ^[0-9a-f]{40}$ &&
   ${GITHUB_RUN_ID:-} =~ ^[0-9]+$ && ${GITHUB_RUN_ATTEMPT:-} =~ ^[0-9]+$ &&
   ${COMPUTE_CHECK_APPROVED:-} == "$pool" && ${CONVEX_DEPLOY_KEY:-} == prod:fiery-rat-314\|* &&
   ${ACTIONS_ID_TOKEN_REQUEST_URL:-} == https://*.actions.githubusercontent.com/* &&
   -n ${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-} ]] || exit 1
source ci/compute-convex.sh
convex() { convexCli run "$@"; }

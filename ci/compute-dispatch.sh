#!/usr/bin/env bash
# This hook runs inside the existing reusable pipeline's Production job. Verification never invokes deploy.
set +x
set -euo pipefail
# A normal deploy and the provisioner receive no inherited proof controls.
unset COMPUTE_CHECK_APPROVED COMPUTE_CHECK_ACCOUNT COMPUTE_CHECK_REGION COMPUTE_CHECK_INVENTORY
unset COMPUTE_CHECK_TEMPORARY COMPUTE_CHECK_STORAGE COMPUTE_SCOPED_CLEANUP_VERIFIED COMPUTE_PROOF_MODE
case ${GITHUB_EVENT_NAME:-} in
  push) exec jive-organization cicd deploy ;;
  workflow_dispatch) ;;
  *) exit 1 ;;
esac
# Read dispatch data as JSON. Never splice a workflow expression into a command.
inputs=$(jq -cse '
  select(length == 1) | .[0].inputs |
  select(type == "object" and all(.[]; type == "string") and
    (keys - ["package","version","expected_head","compute_mode","compute_head","compute_approval"] == []))' "$GITHUB_EVENT_PATH")
mode=$(jq -er '.compute_mode | select(test("^[a-z-]+\\z"))' <<<"$inputs")
case "$mode" in
  normal)
    jq -e 'all(to_entries[]; .key == "compute_mode" or (.value == ""))' <<<"$inputs" >/dev/null
    exec jive-organization cicd deploy ;;
  observe|drain) ;;
  *) exit 1 ;;
esac

umask 077
phase=identity
trap 'echo "::error::Compute verification stopped during $phase. Inspect this run and any stored proof before retrying."' ERR
pool=jive-compute-test
attachment=computeDigitalOcean:jd77bzafvry012w90k8majqqed8ke9j3
[[ $GITHUB_ACTIONS == true && $GITHUB_REPOSITORY == jive-sh/organization && $GITHUB_REPOSITORY_ID == 1477074706 &&
   $GITHUB_WORKFLOW_REF == jive-sh/organization/.github/workflows/pipeline.yml@refs/heads/main &&
   $GITHUB_REF == refs/heads/main && $GITHUB_SHA =~ ^[0-9a-f]{40}$ && $GITHUB_RUN_ID =~ ^[0-9]+$ &&
   $GITHUB_RUN_ATTEMPT == 1 && $RUNNER_ENVIRONMENT == github-hosted && $JIVE_DEPLOY_ENVIRONMENT == Production &&
   $ACTIONS_ID_TOKEN_REQUEST_URL == https://*.actions.githubusercontent.com/* && -n $ACTIONS_ID_TOKEN_REQUEST_TOKEN ]]
jq -e --arg sha "$GITHUB_SHA" '.provider == "Github" and .repository == {owner:"jive-sh",name:"organization"} and
  .sourceBranch == "main" and .sourceCommitSha == $sha and .event.type == "DIRECT_WORKFLOW_RUN"' <<<"$JIVE_PIPELINE_CONTEXT" >/dev/null
jq -e --arg sha "$GITHUB_SHA" --arg pool "$pool" '
  .compute_head == $sha and .compute_approval == $pool and
  ([.package,.version,.expected_head] | all(. == null or . == ""))' <<<"$inputs" >/dev/null
jq -e '.name == "jive-sh-organization" and .jive.organization.name == "jive-sh" and
  .jive.cicd.deploy.branches.main == ["Production"] and .jive.cicd.deploy.previews == false and
  .jive.cicd.deploy.sequentially == true' package.json >/dev/null

phase=release
[[ -f ci/legacy-compute-fence.sh && ! -f ci/compute-check.sh ]]
jq -e '.dependencies["jive-connector-digitalocean"] == "0.1.2"' package.json >/dev/null

# Suppress CLI diagnostics and summaries before any credential-bearing command.
summary=$GITHUB_STEP_SUMMARY
export GITHUB_STEP_SUMMARY=/dev/null
exec 2>/dev/null
# Only the shared main deploy job may obtain the managed key. No inherited Convex target, runner output or artifact.
phase=provision
private=$(mktemp -d "$RUNNER_TEMP/compute.XXXXXXXX")
trap 'rm -rf -- "$private"' EXIT
export HOME="$private"
unset CONVEX_DEPLOY_KEY CONVEX_SELF_HOSTED_ADMIN_KEY CONVEX_SELF_HOSTED_URL CONVEX_URL CONVEX_SITE_URL CONVEX_CLOUD_URL
export CONVEX_DEPLOYMENT=""
[[ ! -e .convex ]] && ! compgen -G '.env*' >/dev/null || exit 1
jive() { timeout -k 5s 120s bun x @jive-sh/jive@0.15.1 "$@" 2>/dev/null; }
jive login --cicd >/dev/null
key=$(jive provision convex-deployment jive-sh | jq -ser '
  select(length == 1) | .[0] | select(.hosting == "managed" and .url == "https://fiery-rat-314.convex.cloud" and
    (has("adminKey") | not)) | .deployKey | select(test("^prod:fiery-rat-314[|][^[:space:][:cntrl:]]+$"))' 2>/dev/null)
printf '::add-mask::%s\n' "${key//%/%25}"
export CONVEX_DEPLOY_KEY="$key"
unset key
phase=attachment
if ! roster=$(timeout -k 5s 35s node_modules/.bin/convex run --component computeDigitalOcean \
  connection:forOrganization '{"organization":"jive-sh"}'); then
  echo '::error::Cannot read the installed DigitalOcean attachment roster.'
  exit 1
fi
if ! COMPUTE_CHECK_ACCOUNT=$(jq -ser --arg id "${attachment#*:}" -f ci/compute-account.jq <<<"$roster"); then
  jq -cs --arg id "${attachment#*:}" --arg diagnostic yes -f ci/compute-account.jq <<<"$roster"
  exit 1
fi
unset roster
export COMPUTE_CHECK_ACCOUNT COMPUTE_CHECK_APPROVED="$pool"
# The staging verifier already strips raw histories from its aggregate receipt.
export GITHUB_STEP_SUMMARY="$summary"
phase=legacy-observation
if [[ $mode == observe ]]; then
  timeout -k 5s 300s bash ci/legacy-compute-fence.sh --before
else
  phase=legacy-drain
  timeout -k 5s 450s bash ci/legacy-compute-fence.sh --require-idle
fi

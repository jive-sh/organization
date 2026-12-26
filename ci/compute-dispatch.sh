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
  readback) ;;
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
# No preliminary filesystem-only package may authorize a cutover or a paid proof.
jq -e --arg c "$attachment" --arg p "$pool" '
  .dependencies["@jive-sh/workflow-platform"] == "4.3.0" and
  .dependencies["jive-abstract-organization"] == "0.43.0" and
  .dependencies["jive-agentic-workflow-skill-refinement"] == "0.9.1" and
  .dependencies["jive-agentic-workflow-command-doc-maintenance"] == "0.4.0" and
  .dependencies["jive-agentic-workflow-comment-answering"] == "0.7.1" and
  .dependencies["jive-agentic-workflow-compute-check"] == "0.5.0" and
  .dependencies["jive-resource-provider-compute"] == "0.2.1" and
  .dependencies["jive-connector-digitalocean"] == "0.5.0" and
  [.jive.organization.namedResources[] | select(.name == "computeCheckWorkers")] ==
    [{provider:"compute",type:"worker",name:"computeCheckWorkers",connection:$c,instance:$p}]' package.json >/dev/null
for package in jive-connector-digitalocean jive-resource-provider-compute; do
  dir=node_modules/$package
  version=$(jq -er --arg p "$package" '.dependencies[$p]' package.json)
  jq -e --arg p "$package" --arg v "$version" '.name == $p and .version == $v' "$dir/package.json" >/dev/null
done
connector=node_modules/jive-connector-digitalocean/node_modules/jive-abstract-connector
[[ -d $connector ]] || connector=node_modules/jive-abstract-connector
jq -e '.name == "jive-abstract-connector" and .version == "0.14.0"' "$connector/package.json" >/dev/null
provider=node_modules/jive-resource-provider-compute/node_modules/jive-abstract-resource-provider
[[ -d $provider ]] || provider=node_modules/jive-abstract-resource-provider
jq -e '.name == "jive-abstract-resource-provider" and .version == "0.3.1"' "$provider/package.json" >/dev/null

# Suppress CLI diagnostics and summaries before any credential-bearing command.
summary=$GITHUB_STEP_SUMMARY
export GITHUB_STEP_SUMMARY=/dev/null
exec 2>/dev/null
# Only the shared main deploy job may obtain the managed key. No inherited Convex target, runner output or artifact.
phase=provision
private=$(mktemp -d "$RUNNER_TEMP/compute.XXXXXXXX")
trap 'rm -rf -- "$private"' EXIT
export HOME="$private"
unset "${!CONVEX_@}"
export CONVEX_DEPLOYMENT=""
[[ ! -e .convex ]] && ! compgen -G '.env*' >/dev/null || exit 1
jive() { timeout -k 5s 120s bun x @jive-sh/jive@0.15.1 "$@" 2>/dev/null; }
jive login --cicd >/dev/null
started=$SECONDS
key=$(jive provision convex-deployment jive-sh | jq -ser '
  select(length == 1) | .[0] | select(.hosting == "managed" and .url == "https://fiery-rat-314.convex.cloud" and
    (has("adminKey") | not)) | .deployKey | select(test("^prod:fiery-rat-314[|][^[:space:][:cntrl:]]+$"))' 2>/dev/null)
printf '::add-mask::%s\n' "${key//%/%25}"
export CONVEX_DEPLOY_KEY="$key"
unset key
phase=attachment
source ci/compute-account.sh
source ci/compute-convex.sh
convex() { convexCli run "$@"; }
selection=$(readInstalledAccount "${attachment#*:}")
if ! COMPUTE_CHECK_ACCOUNT=$(jq -er 'select(.state == "verified") | .account' <<<"$selection"); then
  jq -c 'del(.account)' <<<"$selection"
  exit 1
fi
jq -c 'del(.account)' <<<"$selection"
unset selection
export COMPUTE_CHECK_ACCOUNT COMPUTE_CHECK_APPROVED="$pool"

source ci/compute-ci.sh
source ci/compute-team.sh
[[ $connection == "$attachment" ]]
verifyProofAttachment >/dev/null
phase=readback
export GITHUB_STEP_SUMMARY="$summary"
bash ci/compute-readback.sh | tee -a "$summary"

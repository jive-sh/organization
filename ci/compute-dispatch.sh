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
  observe|drain|readback|proof-reserved|proof-temporary) ;;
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
  .dependencies["@jive-sh/workflow-platform"] == "2.5.0" and
  .dependencies["jive-abstract-organization"] == "0.27.0" and
  .dependencies["jive-agentic-workflow-compute-check"] == "0.3.0" and
  .dependencies["jive-abstract-resource-provider-compute"] == "0.3.0" and
  .dependencies["jive-connector-digitalocean"] == "0.3.0" and
  [.jive.organization.namedResources[] | select(.name == "computeCheckWorkers")] ==
    [{provider:"compute",type:"worker",name:"computeCheckWorkers",connection:$c,instance:$p}]' package.json >/dev/null
for package in jive-connector-digitalocean jive-abstract-resource-provider-compute; do
  dir=node_modules/$package
  jq -e --arg p "$package" '.name == $p and .version == "0.3.0"' "$dir/package.json" >/dev/null
  connector=$dir/node_modules/jive-abstract-connector
  [[ -d $connector ]] || connector=node_modules/jive-abstract-connector
  jq -e '.name == "jive-abstract-connector" and .version == "0.11.0"' "$connector/package.json" >/dev/null
done

phase=approval
if [[ $mode == proof-* ]]; then
  # This pin belongs to the signed release. A dispatch cannot choose its cleanup evidence.
  reviewed_cleanup_run='49494817793'
  [[ $reviewed_cleanup_run =~ ^[1-9][0-9]{0,19}$ ]]
fi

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
started=$SECONDS
key=$(jive provision convex-deployment jive-sh | jq -ser '
  select(length == 1) | .[0] | select(.hosting == "managed" and .url == "https://fiery-rat-314.convex.cloud" and
    (has("adminKey") | not)) | .deployKey | select(test("^prod:fiery-rat-314[|][^[:space:][:cntrl:]]+$"))' 2>/dev/null)
printf '::add-mask::%s\n' "${key//%/%25}"
export CONVEX_DEPLOY_KEY="$key"
unset key
phase=attachment
COMPUTE_CHECK_ACCOUNT=$(timeout -k 5s 35s node_modules/.bin/convex run --component computeDigitalOcean \
  connection:forOrganization '{"organization":"jive-sh"}' | jq -ser --arg id "${attachment#*:}" -f ci/compute-account.jq)
export COMPUTE_CHECK_ACCOUNT COMPUTE_CHECK_APPROVED="$pool"

source ci/compute-ci.sh
source ci/compute-team.sh
[[ $connection == "$attachment" ]]
verifyProofAttachment >/dev/null
phase=observation
bash ci/compute-quiescence.sh | jq -se '
  select(length == 2 and .[1] == true) | .[0] |
  [.counts.queued,.counts.running,(.launches|length),(.pendingRemoval|length)] |
  select(all(.[]; type == "number" and . >= 0 and . == floor)) |
  {queued:.[0],running:.[1],launches:.[2],pendingRemoval:.[3]}'
if [[ $mode == observe ]]; then exit 0; fi
if [[ $mode == drain || $mode == proof-* ]]; then
  phase=drain
  bash ci/compute-quiescence.sh --require-idle >/dev/null
  if [[ $mode == drain ]]; then
    # Counts alone cannot fence another legacy reservation.
    convex computeLauncher:legacyFence '{}' | jq -se --arg p "$pool" --arg c "${attachment#*:}" '
      length == 1 and (.[0] | .organization == "jive-sh" and .fencedPool == $p and .active == false and
        (.launches | type == "array" and all(.[]; .state == "ended" and .connection == $c)))' >/dev/null
    echo 'Legacy fence and idle gate passed.'
    exit 0
  fi
fi
phase=readback
bash ci/compute-readback.sh >/dev/null
echo 'Production readback passed.'
if [[ $mode == readback ]]; then exit 0; fi
phase=proof
# The managed key lives one hour. Allow 25 minutes for work and leave 25 minutes plus margin for EXIT cleanup.
# Signal only the shell. Its TERM trap exits through cleanup, which must never be force-killed.
(( SECONDS - started < 240 ))
[[ $mode == proof-reserved || $mode == proof-temporary ]]
COMPUTE_PROOF_MODE="$mode" COMPUTE_SCOPED_CLEANUP_VERIFIED="$pool" \
  timeout --foreground --signal=TERM 1500s bash ci/compute-check.sh >/dev/null
phase=cleanup
bash ci/compute-quiescence.sh --proof-idle >/dev/null
bash ci/compute-readback.sh >/dev/null
# No worker responses, signed URLs, file references or credentials go to the summary.
receipt=$(convex --inline-query "
  const row = await ctx.db.query('computeProofs').order('desc').first()
  if (row?.job !== '$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT' || row.connection !== '$attachment' ||
      row.account !== '$COMPUTE_CHECK_ACCOUNT' || !row.verified || !row.report ||
      !row.disabledAt || !row.cleanedAt) return null
  if (row.ownership === 'reserved' && !row.allocationAttempted && !row.creation && !row.createdAt && !row.deletedAt)
    return {filesystem:row.filesystem,preserved:true}
  if (row.ownership !== 'owned' || !row.allocationAttempted || !row.creation ||
      row.filesystem !== '$pool/compute-check-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT') return null
  return {filesystem:row.filesystem,createdAt:row.createdAt,deletedAt:row.deletedAt}" |
  jq -cse --arg mode "$mode" 'select(length == 1) | .[0] |
    select(.filesystem | test("^jive-compute-test/[a-z0-9-]{1,40}\\z")) |
    if .preserved == true then {filesystem,preserved} else
      select($mode == "proof-temporary" and (.createdAt | type == "number" and . > 0) and (.deletedAt | type == "number") and .deletedAt >= .createdAt) |
      .createdAt |= (. / 1000 | todateiso8601) | .deletedAt |= (. / 1000 | todateiso8601)
    end')
printf '%s\n' "$receipt" | tee -a "$summary"
printf 'Verified %s on %s, run %s-%s. Read-only proof, cleanup and readback passed.\n' \
  "$mode" "$GITHUB_SHA" "$GITHUB_RUN_ID" "$GITHUB_RUN_ATTEMPT" | tee -a "$summary"

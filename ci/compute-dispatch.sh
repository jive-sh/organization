#!/usr/bin/env bash
# This hook runs inside the existing reusable pipeline's Production job. Verification never invokes deploy.
set +x
set -euo pipefail
case ${GITHUB_EVENT_NAME:-} in
  push) exec jive-organization cicd deploy ;;
  workflow_dispatch) ;;
  *) exit 1 ;;
esac
inputs=$(jq -ce '.inputs | select(type == "object")' "$GITHUB_EVENT_PATH")
mode=$(jq -er '.compute_mode' <<<"$inputs")
case "$mode" in
  normal)
    jq -e 'all(to_entries[]; .key == "compute_mode" or (.value == ""))' <<<"$inputs" >/dev/null
    exec jive-organization cicd deploy ;;
  observe|drain|readback|proof-reserved|proof-temporary) ;;
  *) exit 1 ;;
esac

umask 077
phase=identity
trap 'echo "::error::Compute verification stopped during $phase. Inspect the protected run and any stored proof before retrying."' ERR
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
  (.compute_team == null or .compute_team == "" or (.compute_team | test("^[a-zA-Z0-9-]{1,80}$"))) and
  ([.package,.version,.expected_head] | all(. == null or . == ""))' <<<"$inputs" >/dev/null
export COMPUTE_CHECK_APPROVED="$pool"
unset COMPUTE_CHECK_TEMPORARY COMPUTE_SCOPED_CLEANUP_VERIFIED COMPUTE_CHECK_INVENTORY COMPUTE_CHECK_REGION
jq -e '.name == "jive-sh-organization" and .jive.organization.name == "jive-sh" and
  .jive.cicd.deploy.branches.main == ["Production"] and .jive.cicd.deploy.previews == false and
  .jive.cicd.deploy.sequentially == true' package.json >/dev/null

phase=release
legacy=false
if [[ -f ci/legacy-compute-fence.sh && ! -f ci/compute-check.sh ]]; then
  [[ $mode == observe || $mode == drain ]]
  # The staging verifier checks the old direct binding, exact attachment and deployed function set.
  jq -e '.dependencies["jive-connector-digitalocean"] == "0.1.2"' package.json >/dev/null
  legacy=true
else
  # No preliminary filesystem-only package may authorize a cutover or a paid proof.
  jq -e --arg c "$attachment" --arg p "$pool" '
    .dependencies["@jive-sh/workflow-platform"] == "2.3.0" and
    .dependencies["jive-abstract-organization"] == "0.26.0" and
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
fi

# Only this protected job may obtain the managed key. No inherited Convex target, runner output or artifact.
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
requested_account=$(jq -r '.compute_team // ""' <<<"$inputs")
COMPUTE_CHECK_ACCOUNT=$(timeout -k 5s 35s node_modules/.bin/convex run --component computeDigitalOcean connection:forOrganization '{"organization":"jive-sh"}' |
  jq -ser --arg id "${attachment#*:}" --arg requested "$requested_account" '
    select(length == 1 and (.[0] | type == "array")) | .[0] as $roster |
    [$roster[] | select(.connection == $id) | .account.id] |
    select(length == 1) | .[0] as $account |
    select($account | type == "string" and test("^[a-zA-Z0-9-]{1,80}$")) |
    select(($requested == "" or $requested == $account) and
      ([$roster[] | select(.account.id == $account)] | length == 1))')
export COMPUTE_CHECK_ACCOUNT

phase=approval
if [[ $mode == proof-* ]]; then
  # Pin only the reviewed final scoped cleanup run in the signed release change. No dispatch self-certification.
  reviewed_cleanup_run='49491929854'
  [[ $reviewed_cleanup_run =~ ^[1-9][0-9]{0,19}$ ]]
  jq -e --arg reviewed "$reviewed_cleanup_run" '.compute_cleanup_run == $reviewed' <<<"$inputs" >/dev/null
  COMPUTE_CHECK_REGION=$(jq -er '.compute_region | select(test("^[a-z]+[0-9]+$"))' <<<"$inputs")
  export COMPUTE_CHECK_REGION
  COMPUTE_CHECK_INVENTORY=$(jq -ce --arg pool "$pool" --arg connection "$attachment" --arg team "$COMPUTE_CHECK_ACCOUNT" --arg run "$GITHUB_RUN_ID" \
    --arg attempt "$GITHUB_RUN_ATTEMPT" --arg mode "$mode" '
    .compute_region as $region | .compute_inventory | fromjson |
    select(.organization == "jive-sh" and .pool == $pool and .connection == $connection and .account == $team and
      .complete == true and .region == $region and .vpc == "default" and
      (.reservations | type == "array") and (has("run") or has("attempt") | not)) |
    if $mode == "proof-reserved" then
      select(has("temporary") == false and (.reservations | length) == 1 and
        (.reservations[0] | .exclusive == true and .region == $region and .vpc == "default" and
          (.sizeGib | type == "number" and . > 0 and floor == .) and (.id | test("^jive-compute-test/[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$"))))
    else
      select(.tier == "standard" and .reservations == [] and (.temporary | keys == ["exclusive","monthCents"] and .exclusive == true and
        (.monthCents | type == "number" and . == floor and . > 0 and . <= 750))) |
      .temporary.id = ($pool + "/compute-check-" + $run + "-" + $attempt)
    end | .run = $run | .attempt = $attempt' <<<"$inputs")
  export COMPUTE_CHECK_INVENTORY COMPUTE_SCOPED_CLEANUP_VERIFIED="$pool"
  if [[ $mode == proof-temporary ]]; then export COMPUTE_CHECK_TEMPORARY="$pool"; fi
else
  jq -e '[.compute_region,.compute_inventory,.compute_cleanup_run] | all(. == null or . == "")' <<<"$inputs" >/dev/null
fi

# Discard raw command output including CLI errors. Only counts and fixed progress labels reach the run.
summary=$GITHUB_STEP_SUMMARY
export GITHUB_STEP_SUMMARY=/dev/null
exec 2>/dev/null
if $legacy; then
  # The staging verifier already strips raw histories from its aggregate receipt.
  export GITHUB_STEP_SUMMARY="$summary"
  phase=legacy-observation
  if [[ $mode == observe ]]; then
    timeout -k 5s 300s bash ci/legacy-compute-fence.sh --before
  else
    phase=legacy-drain
    timeout -k 5s 450s bash ci/legacy-compute-fence.sh --require-idle
  fi
  exit 0
fi
phase=attachment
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
timeout --foreground --signal=TERM 1500s bash ci/compute-check.sh >/dev/null
phase=cleanup
bash ci/compute-quiescence.sh --proof-idle >/dev/null
bash ci/compute-readback.sh >/dev/null
# No worker responses, signed URLs, file references or credentials go to the summary.
receipt=$(convex --inline-query "
  const row = await ctx.db.query('computeProofs').order('desc').first()
  if (row?.job !== '$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT' || !row.verified ||
    !row.report || !row.disabledAt || !row.cleanedAt) return null
  if (row.ownership === 'reserved' && !row.deletedAt) return { filesystem: row.filesystem, preserved: true }
  if (row.ownership === 'owned' && row.createdAt && row.deletedAt)
    return { filesystem: row.filesystem, createdAt: row.createdAt, deletedAt: row.deletedAt }
  return null" | jq -cse 'select(length == 1) | .[0] | select(. != null) |
    if .preserved == true then . else
      .createdAt |= (. / 1000 | todateiso8601) | .deletedAt |= (. / 1000 | todateiso8601)
    end')
printf '%s\n' "$receipt" | tee -a "$summary"
printf 'Verified %s on %s, run %s-%s. Read-only proof, cleanup and readback passed.\n' \
  "$mode" "$GITHUB_SHA" "$GITHUB_RUN_ID" "$GITHUB_RUN_ATTEMPT" | tee -a "$summary"

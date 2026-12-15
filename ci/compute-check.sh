#!/usr/bin/env bash
# Paid acceptance fixture for the signed, serialized organization deploy job only.
source ci/compute-ci.sh
source ci/compute-team.sh
source ci/compute-storage.sh
source ci/compute-temporary.sh
source ci/compute-cleanup.sh

[[ ${COMPUTE_SCOPED_CLEANUP_VERIFIED:-} == "$pool" &&
   ${COMPUTE_CHECK_ACCOUNT:-} =~ ^[a-zA-Z0-9-]{1,80}$ &&
   -n ${GITHUB_STEP_SUMMARY:-} ]] || exit 1
[[ ${COMPUTE_PROOF_MODE:-} == proof-reserved || ${COMPUTE_PROOF_MODE:-} == proof-temporary ]] || exit 1
[[ $GITHUB_RUN_ATTEMPT == 1 ]] || exit 1
unset COMPUTE_CHECK_REGION COMPUTE_CHECK_INVENTORY COMPUTE_CHECK_TEMPORARY
job=$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT
fixture=proof-$(openssl rand -hex 16)
deadline=$((SECONDS + 2400))
bash ci/compute-quiescence.sh --proof-idle
bash ci/compute-readback.sh
verifyProofAttachment
record "Paid proof preflight confirmed one attachment for the approved team on $connection"
convex workflows:workflow '{"workflow":"computeMountCheck"}' |
  jq -e '.graph.steps as $steps |
    ($steps | map(.id) | sort) == ["cleanupInputs","onMountedMachine","seedInputs"] and
    all($steps[]; .id as $step |
      (.machine.filesystems | length) == 1 and
      (.machine.filesystems[0] | .filesystem == "inputs" and .path == "/mnt/compute-check" and
        ((.readOnly == true) == ($step == "onMountedMachine"))) and
      .machine.most == 1 and .machine.cpus == 1 and .machine.memoryGib == 1 and .machine.timeoutSeconds == 600)'

selectProofStorage
verifyProofGrants
placementWorker=
if $temporary; then measurePlacement; fi
# The caller gate may observe a repository account. Keep it outside read-only inspection.
post caller '{}' | jq -e --arg holder "$holder" '.status == "allowed" and .kind == "job" and .holder == $holder' >/dev/null
if ! $temporary; then
  readShare
  record "Confirmed reserved $share ($providerName) for $fixture"
fi
proofArgs=$(jq -cn --arg fixture "$fixture" '{fixture:$fixture}')
beginArgs=$(jq -cn --arg fixture "$fixture" --arg filesystem "$share" --arg job "$job" \
  --arg account "$COMPUTE_CHECK_ACCOUNT" --arg connection "$connection" --argjson temporary "$temporary" \
  --arg region "$COMPUTE_CHECK_REGION" --arg worker "$placementWorker" --arg shareId "$shareId" '
  {fixture:$fixture,job:$job,account:$account,region:$region,
   binding:{workflow:"computeMountCheck",resource:"inputs",connection:$connection,instance:$filesystem}} +
  (if $temporary then {ownership:"planned",placementWorker:$worker}
    else {ownership:"reserved",reservedShareId:$shareId} end)')
verifyProofAttachment
# The receipt commits before any worker RPC. Repeating begin with the same owner cannot allocate.
trap cleanup EXIT
trap 'exit 130' INT TERM
retry 3 convex computeProof:begin "$beginArgs" >/dev/null
verifyStorageSelection
if $temporary; then allocateTemporary; fi
readShare

# Submit binds only the proof input and calls workflows:createTask in the same transaction.
verifyProofAttachment
submitArgs=$(jq -ce --argjson share "$readyShare" '. + {share:$share}' <<<"$proofArgs")
task=$(convex computeProof:submit "$submitArgs" | jq -er 'select(type == "string" and length > 0)')
record "computeMountCheck task $task for $fixture"
args=$(jq -cn --arg task "$task" '{workflow:"computeMountCheck",task:$task}')
for attempt in {1..90}; do
  (( SECONDS < deadline )) || exit 1
  result=$(convex workflows:task "$args")
  if jq -e '.endedAs != null' <<<"$result" >/dev/null; then break; fi
  sleep 10
done
worker=$(jq -er --arg fixture "$fixture" --arg by "$job" --arg task "$task" '
  select(.id == $task and .endedAs == "checked" and .fields.requestedBy == $by and .fields.fixture == $fixture and
    (.fields.machine | startswith("jive-compute-test/")) and any(.files[]; .name == "machine.json")) |
  .fields.machine as $machine | select(any(.stepRuns[]; .step == "onMountedMachine" and .status == "ended" and
    .endState == "checked" and .worker == ("compute:" + $machine) and (.note | contains("(EROFS)")))) | $machine' <<<"$result")
args=$(jq -cn --arg worker "$worker" '{worker:$worker}')
for attempt in {1..24}; do
  (( SECONDS < deadline )) || exit 1
  if convex computeLauncher:launched "$args" | jq -e --arg worker "$worker" --arg share "$share" --arg connection "${connection#*:}" '
    select(.worker == $worker and .workflow == "computeMountCheck" and .step == "onMountedMachine" and
      (.assignment.machine.filesystems == [{filesystem:$share,path:"/mnt/compute-check",readOnly:true}]) and
      (.assignment.identity | type == "string" and length > 0) and
      .resource == "machines" and .holder == "workflow:computeMountCheck" and .connection == $connection and
      .assignment.mount == "computeDigitalOcean" and .receipt.organization == "jive-sh" and .receipt.pool == "jive-compute-test" and
      .state == "ended" and (.result == "succeeded" or .result == "removed")) |
    {worker,workflow,step,result,startedAt,endedAt}'; then break; fi
  (( attempt < 24 )) || exit 1
  sleep 10
done
# Inspect the retained record without taking the workflow holder’s identity or invoking a worker action.
[[ $worker =~ ^jive-compute-test/[a-z0-9-]{1,40}$ ]] || exit 1
helperRecord "${worker#*/}" | jq -e --arg account "$COMPUTE_CHECK_ACCOUNT" --arg region "$COMPUTE_CHECK_REGION" \
  --arg c "${connection#*:}" --arg worker "$worker" '
  .worker == $worker and .connection == $c and .account == $account and .region == $region and
  .caller == {holder:"workflow:computeMountCheck",organization:"jive-sh"} and
  (.machineRemovedAt | type == "number" and . > 0)'
bash ci/compute-quiescence.sh --proof-idle
convex computeProof:disable "$proofArgs" | jq -e '.disabled and .verified' >/dev/null
record "Saved machine.json and the proof receipt for $fixture before cleanup"
record "Verified known.txt and EROFS on $worker for task $task"

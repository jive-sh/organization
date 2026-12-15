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
seed=seed-${GITHUB_RUN_ID}-$GITHUB_RUN_ATTEMPT
cleaner=clean-${GITHUB_RUN_ID}-$GITHUB_RUN_ATTEMPT
deadline=$((SECONDS + 2400))
bash ci/compute-quiescence.sh --proof-idle
# This is a proof-only workflow. Never resume a previous interrupted request.
convex --component computeMountCheck --inline-query '
  const row = await ctx.db.query("workflows").withIndex("by_name", q => q.eq("name", "computeMountCheck")).unique()
  return row !== null && row.paused !== true' | jq -e '. == true'
bash ci/compute-readback.sh
verifyProofAttachment
record "Paid proof preflight confirmed one attachment for the approved team on $connection"
convex workflows:workflow '{"workflow":"computeMountCheck"}' |
  jq -e '.graph.steps | length == 1 and .[0].id == "onMountedMachine" and
    .[0].machine.filesystems == [{filesystem:"inputs", path:"/mnt/compute-check", readOnly:true}] and
    .[0].machine.most == 1 and .[0].machine.cpus == 1 and .[0].machine.memoryGib == 1 and .[0].machine.timeoutSeconds == 600'

measurePlacement
selectProofStorage
helperRecord "$seed" | jq -e '. == null'
if ! $temporary; then helperRecord "$cleaner" | jq -e '. == null'; fi
# Check the existing repository grants without issuing a token, creating a worker or expanding reach.
convex --component computeDigitalOcean --inline-query "
  const id = ctx.db.normalizeId('connections', '${connection#*:}')
  const row = id && await ctx.db.get(id)
  if (!row) return false
  const use = row.shared ? await ctx.db.query('connectionUses').withIndex('by_organization_system_and_connection',
    q => q.eq('organization','jive-sh').eq('system','digitalocean').eq('connection',id)).unique() : row
  if (!use || !(use.reach.includes('$pool') || use.reach.includes('*'))) return false
  const held = await ctx.db.query('grants').withIndex('by_connection_and_holder',
    q => q.eq('connection',id).eq('holder','$holder')).collect()
  const grants = held.filter(g => g.organization === (row.shared ? 'jive-sh' : undefined))
  const allowed = (resourceType, instance, permission) => grants.some(g =>
    g.resourceType === resourceType && g.instance === instance && g.permission === permission &&
    g.names === (instance === '$pool' ? 'createdIn' : 'resource') && g.immutableId === undefined)
  return !grants.some(g => g.instance === '*' || (g.instance !== '$pool' && !g.instance.startsWith('$pool/'))) &&
    allowed('worker','$pool','run') && allowed('worker','$pool/$seed','run') &&
    ($temporary ? allowed('filesystem','$share','administer') : allowed('worker','$pool/$cleaner','run')) &&
    allowed('filesystem','$share','mount')" |
  jq -e '. == true'
# The caller gate may observe a repository account. Keep it outside read-only inspection.
post caller '{}' | jq -e --arg holder "$holder" '.status == "allowed" and .kind == "job" and .holder == $holder' >/dev/null
if ! $temporary; then
  readShare
  record "Confirmed reserved $share ($providerName) for $fixture"
fi
proofArgs=$(jq -cn --arg fixture "$fixture" '{fixture:$fixture}')
beginArgs=$(jq -cn --arg fixture "$fixture" --arg filesystem "$share" --arg job "$job" \
  --arg account "$COMPUTE_CHECK_ACCOUNT" --arg connection "$connection" --argjson temporary "$temporary" \
  --arg region "$COMPUTE_CHECK_REGION" --arg worker "$placementWorker" '
  {fixture:$fixture,job:$job,account:$account,region:$region,
   binding:{workflow:"computeMountCheck",resource:"inputs",connection:$connection,instance:$filesystem}} +
  (if $temporary then {ownership:"planned",placementWorker:$worker} else {ownership:"reserved"} end)')
fixtureArmed=false
helper=
verifyProofAttachment
# The receipt commits before any worker RPC. Repeating begin with the same owner cannot allocate.
trap cleanup EXIT
trap 'exit 130' INT TERM
retry 3 convex computeProof:begin "$beginArgs" >/dev/null
verifyStorageSelection
if $temporary; then allocateTemporary; else fixtureArmed=true; fi
runHelper "$seed" "$seedScript"
readShare

# Submit binds only the proof input and calls workflows:createTask in the same transaction.
verifyProofAttachment
task=$(convex computeProof:submit "$proofArgs" | jq -er 'select(type == "string" and length > 0)')
record "computeMountCheck task $task for $fixture"
convex workflows:resourceRequirements '{"workflow":"computeMountCheck"}' |
  jq -e --arg c "$connection" --arg pool "$pool" --arg share "$share" '
    length == 2 and all(.[]; .status == "bound" and .binding.connection == $c and .provider == "compute" and
    ((.name == "machines" and .type == "worker" and .permissions == ["run"] and .binding.instance == $pool) or
     (.name == "inputs" and .type == "filesystem" and .permissions == ["mount"] and .binding.instance == $share)))'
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
      .assignment.machine.filesystems == [{filesystem:$share,path:"/mnt/compute-check",readOnly:true}] and
      .resource == "machines" and .holder == "workflow:computeMountCheck" and .connection == $connection and
      .assignment.mount == "computeDigitalOcean" and .receipt.organization == "jive-sh" and .receipt.pool == "jive-compute-test" and
      .state == "ended" and (.result == "succeeded" or .result == "removed")) |
    {worker,workflow,step,result,startedAt,endedAt}'; then break; fi
  (( attempt < 24 )) || exit 1
  sleep 10
done
# Inspect the retained record without taking the workflow holder’s identity or invoking a worker action.
[[ $worker =~ ^jive-compute-test/[a-z0-9-]{1,40}$ ]] || exit 1
helperRecord "${worker#*/}" | jq -e --arg account "$COMPUTE_CHECK_ACCOUNT" --arg region "$COMPUTE_CHECK_REGION" '
  .account == $account and .region == $region and .caller.holder == "workflow:computeMountCheck" and
  .caller.organization == "jive-sh" and .machineRemovedAt != null'
bash ci/compute-quiescence.sh --proof-idle
convex computeProof:disable "$proofArgs" | jq -e '.disabled and .verified' >/dev/null
record "Saved machine.json and the proof receipt for $fixture before cleanup"
record "Verified known.txt and EROFS on $worker for task $task"

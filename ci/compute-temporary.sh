#!/usr/bin/env bash
# The old computeCheck always requested volumes: []. New launch rows carry the actual mount list.
# A mountless droplet uses the regional default. Creation explicitly requests that same default.
measurePlacement() {
  local launch worker
  launch=$(convex --inline-query "
    const latest = await ctx.db.query('computeLaunches').withIndex('by_workflow_state',
      q => q.eq('workflow','computeCheck').eq('state','ended')).order('desc').first()
    if (!latest) return null
    return {worker:latest.worker, connection:latest.connection, holder:latest.holder, resource:latest.resource,
      succeeded:latest.result === 'succeeded' && !latest.cleanupUnconfirmed,
      mountless:latest.assignment ? latest.assignment.mount === 'computeDigitalOcean' &&
        latest.assignment.machine.filesystems.length === 0 : !latest.receipt}") || return 1
  worker=$(jq -er --arg c "${connection#*:}" '
    select(.connection == $c and .holder == "workflow:computeCheck" and .resource == "machines" and
      .succeeded == true and .mountless == true) | .worker | select(test("^jive-compute-test/[a-z0-9-]{1,40}$"))' \
    <<<"$launch") || return 1
  helperRecord "${worker#*/}" | jq -e --arg id "$worker" --arg account "$COMPUTE_CHECK_ACCOUNT" \
    --arg region "$COMPUTE_CHECK_REGION" '.worker == $id and .account == $account and .region == $region and
      .caller == {holder:"workflow:computeCheck",organization:"jive-sh"} and .machineRemovedAt != null' >/dev/null || return 1
  placementWorker=$worker
  record "Confirmed mountless worker $worker on $connection in $COMPUTE_CHECK_REGION (regional default VPC)"
}

saveCreation() {
  local receipt
  [[ -n ${creation:-} ]] || return 1
  receipt=$(jq -cn --arg fixture "$fixture" --argjson creation "$creation" '{fixture:$fixture,creation:$creation}') || return 1
  convex computeProof:allocated "$receipt" | jq -e --arg id "$share" '. == $id' >/dev/null || return 1
  owned=true
}

allocateTemporary() {
  local spec reply
  [[ $temporary == true && $allocationArmed == false && $share == "$pool/compute-check-$job" ]] || return 1
  creation=
  owned=false
  removalRequested=false
  inconsistent=false
  spec=$(jq -cn --arg pool "$pool" --arg name "${share#*/}" --arg region "$COMPUTE_CHECK_REGION" \
    '{spec:{pool:$pool,name:$name,region:$region,sizeGib:50}}') || return 1
  lookupShare | jq -se '. == [{status:"missing"}]' >/dev/null || return 1
  convex computeProof:arm "$proofArgs" >/dev/null || return 1
  allocationArmed=true
  record "Confirmed absence and armed cleanup for $fixture $share $providerName" || return 1
  reply=$(compute create-filesystem "$spec") || return 1
  reply=$(jq -cse 'select(length == 1) | .[0]' <<<"$reply") || return 1
  matchesShare ready <<<"$reply" || return 1
  creation=$reply
  retry 3 saveCreation || return 1
  record "Recorded creation of $share ($providerName) in $COMPUTE_CHECK_REGION, 50 GiB" || return 1
  retry 35 readShare
}

# Called only after disable and worker drain. A dropped create reply never authorizes a name-only delete.
removeTemporary() {
  local observed args
  [[ $temporary == true && $allocationArmed == true && $inconsistent == false &&
     $share == "$pool/compute-check-$job" ]] || return 1
  if ! $owned; then saveCreation || return 1; fi
  observed=$(lookupShare) || return 1
  if jq -e '.status == "found"' <<<"$observed" >/dev/null; then
    matchesShare found <<<"$observed" || { inconsistent=true; return 1; }
    args=$(jq -cn --arg id "$share" '{id:$id}') || return 1
    removalRequested=true
    compute remove-filesystem "$args" >/dev/null || true
    observed=$(lookupShare) || return 1
  fi
  [[ $removalRequested == true ]] || return 1
  jq -e '. == {status:"missing"}' <<<"$observed" >/dev/null || return 1
  proofArgs=$(jq -ce --arg removed "$share" '. + {removed:$removed}' <<<"$proofArgs") || return 1
  record "Confirmed deletion of $share ($providerName)"
}

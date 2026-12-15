#!/usr/bin/env bash
# The old computeCheck always requested volumes: []. New launch rows carry the actual mount list.
# A mountless droplet uses the regional default. Creation explicitly requests that same default.
measurePlacement() {
  local launch worker legacy observedRegion
  launch=$(convex computeProof:priorPlacement '{}' | jq -cse '
    select(length == 1) | .[0] | select((.legacy | type == "boolean") and
      (.worker | test("^jive-compute-test/[a-z0-9-]{1,40}\\z")))') || return 1
  worker=$(jq -er .worker <<<"$launch") || return 1
  legacy=$(jq -r .legacy <<<"$launch") || return 1
  observedRegion=$(helperRecord "${worker#*/}" | jq -ser --arg id "$worker" --arg account "$COMPUTE_CHECK_ACCOUNT" \
    --arg c "${connection#*:}" --argjson legacy "$legacy" '
    select(length == 1) | .[0] |
    select(.worker == $id and .account == $account and (.connection == $c or ($legacy and .connection == null)) and
      .caller == {holder:"workflow:computeCheck",organization:"jive-sh"} and .state == "succeeded" and .exitCode == 0 and
      (.endedAt | type == "number" and . > 0) and (.machineRemovedAt | type == "number" and . > 0)) |
    .region | select(type == "string" and test("^[a-z]+[0-9]+\\z"))') || return 1
  [[ $COMPUTE_CHECK_REGION == "$observedRegion" ]] || return 1
  placementWorker=$worker
  record "Confirmed mountless worker $worker on $connection in $COMPUTE_CHECK_REGION (regional default VPC)"
}

saveCreation() {
  local receipt
  [[ -n ${creation:-} && -n $shareId ]] || return 1
  receipt=$(jq -cn --arg fixture "$fixture" --argjson creation "$creation" '{fixture:$fixture,creation:$creation}') || return 1
  convex computeProof:allocated "$receipt" | jq -se --arg id "$shareId" '. == [$id]' >/dev/null || return 1
  owned=true
}

allocateTemporary() {
  local spec reply
  [[ $temporary == true && $allocationArmed == false && $share == "$temporaryShare" && $sizeGib == 50 ]] || return 1
  creation=
  owned=false
  removalRequested=false
  spec=$(jq -cn --arg region "$COMPUTE_CHECK_REGION" '{region:$region,sizeGib:50}') || return 1
  convex computeProof:arm "$proofArgs" | jq -se 'length == 1 and (.[0] | type == "number" and . > 0)' >/dev/null || return 1
  allocationArmed=true
  record "Armed the one 50 GiB Standard create for $fixture $share" || return 1
  reply=$(filesystemCall createFresh "$spec") || return 1
  creation=$(jq -cse --arg region "$COMPUTE_CHECK_REGION" --arg uuid "$providerIdPattern" '
    select(length == 1) | .[0] | select(.status == "created" and .region == $region and
      (.shareId | test($uuid)) and (keys == ["region","shareId","status"]))' <<<"$reply") || return 1
  shareId=$(jq -er .shareId <<<"$creation") || return 1
  retry 3 saveCreation || return 1
  record "Recorded DigitalOcean share $shareId for $share in $COMPUTE_CHECK_REGION" || return 1
  retry 35 readShare
}

# Exact missing is evidence only after this run observed the share and recorded its removal request.
removeTemporary() {
  local observed args reply removal
  [[ $temporary == true && $allocationArmed == true && $inconsistent == false &&
     $share == "$temporaryShare" ]] || return 2
  if ! $owned; then saveCreation || return 1; fi
  observed=$(lookupShare) || return 1
  if matchesShare <<<"$observed"; then
    args=$(jq -cn --arg fixture "$fixture" --arg id "$shareId" '{fixture:$fixture,shareId:$id}') || return 1
    convex computeProof:removing "$args" | jq -se 'length == 1 and (.[0] | type == "number" and . > 0)' >/dev/null || return 1
    removalRequested=true
    args=$(jq -cn --arg id "$shareId" '{shareId:$id}') || return 1
    if reply=$(filesystemCall removeExact "$args"); then
      if ! jq -se '. == [{status:"removed"}] or . == [{status:"missing"}]' <<<"$reply" >/dev/null; then
        inconsistent=true
        return 2
      fi
    fi
    observed=$(lookupShare) || return 1
    if matchesShare <<<"$observed"; then return 1; fi
  fi
  if ! $removalRequested || ! jq -se '. == [{status:"missing"}]' <<<"$observed" >/dev/null; then
    inconsistent=true
    return 2
  fi
  removal=$(jq -cn --arg id "$shareId" '{shareId:$id,status:"missing"}') || return 1
  proofArgs=$(jq -ce --argjson removed "$removal" '. + {removed:$removed}' <<<"$proofArgs") || return 1
  record "Confirmed deletion of DigitalOcean share $shareId for $share"
}

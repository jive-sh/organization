#!/usr/bin/env bash
record() {
  printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" | tee -a "$GITHUB_STEP_SUMMARY"
}

# A signed job identifies reservations. Only an explicitly complete, empty set permits the temporary path.
chooseStorage() {
  local plan selected name
  allocationArmed=false
  temporary=false
  placementWorker=
  plan=$(jq -cse --arg pool "$pool" --arg account "$COMPUTE_CHECK_ACCOUNT" --arg connection "$connection" \
    --arg region "$COMPUTE_CHECK_REGION" --arg run "$GITHUB_RUN_ID" --arg attempt "$GITHUB_RUN_ATTEMPT" '
    select(length == 1) | .[0] | select(.organization == "jive-sh" and .account == $account and .connection == $connection and
      .pool == $pool and .run == $run and .attempt == $attempt and .region == $region and .vpc == "default" and
      .complete == true and (.reservations | type == "array"))' <<<"$1") || return 1
  if jq -e '.reservations == []' <<<"$plan" >/dev/null; then
    [[ ${COMPUTE_CHECK_TEMPORARY:-} == "$pool" ]] || return 1
    name=compute-check-$job
    share="$pool/$name"
    [[ $job =~ ^[0-9]+-[0-9]+$ && ${#name} -le 40 ]] || return 1
    jq -e --arg id "$share" '.temporary.id == $id and .temporary.exclusive == true and
      (.temporary.monthCents | type == "number" and floor == . and . > 0 and . <= 750)' <<<"$plan" >/dev/null || return 1
    sizeGib=50
    temporary=true
  else
    selected=$(jq -ce '.region as $region | .reservations | select(length == 1) | .[0] |
      select(.exclusive == true and .region == $region and .vpc == "default" and
        (.id | test("^jive-compute-test/[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$")) and
        (.sizeGib | type == "number" and . > 0 and floor == .))' <<<"$plan") || return 1
    share=$(jq -er .id <<<"$selected") || return 1
    sizeGib=$(jq -er .sizeGib <<<"$selected") || return 1
  fi
  providerName=jive-${share/\//-}
}

# Read only this ID, through the authenticated repository holder on the installed connection.
lookupShare() {
  local args
  verifyProofAttachment || return 1
  args=$(jq -cn --arg id "$share" --arg connection "${connection#*:}" --arg holder "$holder" \
    '{id:$id,connection:$connection,caller:{holder:$holder,organization:"jive-sh"}}') || return 1
  convex --component computeDigitalOcean filesystems:get "$args" | jq -cse 'select(length == 1) | .[0]'
}

matchesShare() {
  jq -e --arg id "$share" --arg pool "$pool" --arg region "$COMPUTE_CHECK_REGION" --argjson size "$sizeGib" \
    --arg status "$1" '.status == $status and .resource.id == $id and .resource.pool == $pool and
      .resource.name == ($id | split("/")[1]) and .resource.region == $region and .resource.sizeGib == $size and
      (.resource.state == "ready" or .resource.state == "creating")' >/dev/null
}

readShare() {
  local reply
  reply=$(lookupShare) || return 1
  if ! matchesShare found <<<"$reply"; then
    if ${temporary:-false} && jq -e '.status == "found"' <<<"$reply" >/dev/null; then inconsistent=true; fi
    return 1
  fi
  [[ ${inconsistent:-false} == false ]] || return 1
  jq -e '.resource.state == "ready"' <<<"$reply" >/dev/null
}

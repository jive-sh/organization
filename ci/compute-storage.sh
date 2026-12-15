#!/usr/bin/env bash
record() {
  printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" | tee -a "$GITHUB_STEP_SUMMARY"
}

# The signed job supplies a fresh, non-secret inventory from its authorized read-only preflight.
# Connector 0.2.0 returns the logical ID, size and region. It cannot attest the cloud ID or VPC.
storagePlan() {
  local plan=$1 selected
  selected=$(jq -ce --arg pool "$pool" --arg account "$COMPUTE_CHECK_ACCOUNT" --arg connection "$connection" \
    --arg region "$COMPUTE_CHECK_REGION" --arg vpc "$COMPUTE_CHECK_VPC" --arg run "$GITHUB_RUN_ID" \
    --arg attempt "$GITHUB_RUN_ATTEMPT" '
    select(.organization == "jive-sh" and .account == $account and .connection == $connection and
      .pool == $pool and .run == $run and .attempt == $attempt and .region == $region and .vpc == $vpc and
      .complete == true and (.reservations | type == "array" and length == 1)) |
    .reservations[0] | select(.exclusive == true and .region == $region and .vpcIds == [$vpc] and
      .state == "ready" and (.shareId | test("^[a-zA-Z0-9-]{1,80}$")) and
      (.id | test("^jive-compute-test/[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$")) and
      .providerName == ("jive-" + (.id | sub("/"; "-"))) and (.sizeGib | type == "number" and . > 0))' \
    <<<"$plan") || {
      echo "::error::No verified exclusive reservation. No share was created. Confirm provider identity and placement before allocation." >&2
      return 1
    }
  share=$(jq -er .id <<<"$selected") || return 1
  shareId=$(jq -er .shareId <<<"$selected") || return 1
  sizeGib=$(jq -er .sizeGib <<<"$selected") || return 1
  providerName=$(jq -er .providerName <<<"$selected") || return 1
  record "Reserved $connection $share $providerName provider ID $shareId, fixture $fixture"
}

# Exact read through the same mounted component and authenticated repository holder as the helper.
readShare() {
  local args
  verifyTeam || return 1
  args=$(jq -cn --arg id "$share" --arg connection "${connection#*:}" --arg holder "$holder" \
    '{id:$id,connection:$connection,caller:{holder:$holder,organization:"jive-sh"}}') || return 1
  convex --component computeDigitalOcean filesystems:get "$args" |
    jq -e --arg id "$share" --arg pool "$pool" --arg region "$COMPUTE_CHECK_REGION" --argjson size "$sizeGib" '
      .status == "found" and .resource.id == $id and .resource.pool == $pool and
      .resource.name == ($id | split("/")[1]) and .resource.region == $region and
      .resource.sizeGib == $size and .resource.state == "ready"' >/dev/null
}

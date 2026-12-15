#!/usr/bin/env bash
providerIdPattern='^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}\z'
# The owner can grant administer on this exact name before the dispatch has a run ID.
temporaryShare=jive-compute-test/compute-check-temporary

record() {
  printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" | tee -a "$GITHUB_STEP_SUMMARY"
}

# A signed job identifies reservations. Only an explicitly complete, empty set permits the temporary path.
chooseStorage() {
  local plan selected
  allocationArmed=false
  temporary=false
  shareId=
  inconsistent=false
  plan=$(jq -cse --arg pool "$pool" --arg account "$COMPUTE_CHECK_ACCOUNT" --arg connection "$connection" \
    --arg region "$COMPUTE_CHECK_REGION" --arg run "$GITHUB_RUN_ID" --arg attempt "$GITHUB_RUN_ATTEMPT" '
    select(length == 1) | .[0] | select(.organization == "jive-sh" and .account == $account and .connection == $connection and
      .pool == $pool and .run == $run and .attempt == $attempt and .region == $region and .vpc == "default" and
      .complete == true and (.reservations | type == "array"))' <<<"$1") || return 1
  if jq -e '.reservations == []' <<<"$plan" >/dev/null; then
    [[ ${COMPUTE_CHECK_TEMPORARY:-} == "$pool" ]] || return 1
    share=$temporaryShare
    [[ $job =~ ^[0-9]+-[0-9]+$ ]] || return 1
    jq -e --arg id "$share" '.temporary.id == $id and .temporary.exclusive == true and
      (.temporary.monthCents | type == "number" and floor == . and . > 0 and . <= 750)' <<<"$plan" >/dev/null || return 1
    sizeGib=50
    temporary=true
  else
    selected=$(jq -ce --arg uuid "$providerIdPattern" '.region as $region | .reservations | select(length == 1) | .[0] |
      select(.exclusive == true and .region == $region and .vpc == "default" and
        (.id | test("^jive-compute-test/[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?\\z")) and
        (.shareId | test($uuid)) and
        (.sizeGib | type == "number" and . > 0 and floor == .))' <<<"$plan") || return 1
    share=$(jq -er .id <<<"$selected") || return 1
    shareId=$(jq -er .shareId <<<"$selected") || return 1
    sizeGib=$(jq -er .sizeGib <<<"$selected") || return 1
  fi
  providerName=jive-${share/\//-}
}

# The repository is the filesystem operator. No name-only read or delete can resolve a lost create.
filesystemCall() {
  local operation=$1 fields=$2 args
  verifyProofAttachment || return 1
  args=$(jq -ce --arg id "$share" --arg connection "${connection#*:}" --arg holder "$holder" '
    . + {id:$id,connection:$connection,caller:{holder:$holder,organization:"jive-sh"}}' <<<"$fields") || return 1
  convex --component computeDigitalOcean "filesystems:$operation" "$args"
}

lookupShare() {
  local args
  args=$(jq -cen --arg id "$shareId" --arg uuid "$providerIdPattern" 'select($id | test($uuid)) | {shareId:$id}') || return 1
  filesystemCall getExact "$args"
}

matchesShare() {
  jq -se --arg id "$shareId" --arg region "$COMPUTE_CHECK_REGION" --arg uuid "$providerIdPattern" '
    length == 1 and (.[0] | .status == "found" and .shareId == $id and .region == $region and
      (.ready | type == "boolean") and (.vpcIds | type == "array" and all(.[]; test($uuid))) and
      (if .ready then (.vpcIds | length > 0) else true end))' >/dev/null
}

readShare() {
  local reply
  [[ $inconsistent == false ]] || return 2
  reply=$(lookupShare) || return 1
  if ! matchesShare <<<"$reply"; then
    inconsistent=true
    return 2
  fi
  jq -e '.ready == true' <<<"$reply" >/dev/null || return 1
  readyShare=$(jq -c . <<<"$reply")
}

# Only signed reservation records prove exclusivity. Inventory also rules out wildcard and other-pool grants.
proofGrants() {
  verifyProofAttachment || return 1
  readComputeTable grants --component computeDigitalOcean |
    jq -ce --arg c "${connection#*:}" --arg holder "$holder" --arg pool "$pool" '
      [.[] | select(.connection == $c and (.organization == "jive-sh" or .organization == null) and
        (.holder == $holder or .holder == "workflow:computeMountCheck")) |
        {holder, resourceType, permission, instance, names, immutableId}] |
      select(all(.[]; .instance == $pool or (.instance | startswith($pool + "/"))))'
}

verifyProofGrants() {
  proofGrants | jq -e --arg share "$share" --arg pool "$pool" --arg holder "$holder" --argjson temporary "$temporary" '
    def run($actor): any(.[]; .holder == $actor and .resourceType == "worker" and
      .permission == "run" and .instance == $pool and .names == "createdIn" and .immutableId == null);
    run("workflow:computeMountCheck") and
    any(.[]; .holder == $holder and .resourceType == "filesystem" and .permission == "administer" and
      .instance == $share and .names == "resource" and (if $temporary then .immutableId == null else true end))' >/dev/null
}

# Another mountable ID or a declared share prevents assuming there are no eligible reservations.
# Signed main records the rights the provider cannot prove (exclusive use and default VPC).
reservationRecords() {
  local scope=ci/compute-reservations.json
  [[ -f $scope && ! -L $scope ]] || return 1
  jq -cse --arg c "$connection" --arg p "$pool" --arg a "$COMPUTE_CHECK_ACCOUNT" '
    select(length == 1) | .[0] |
    select(.organization == "jive-sh" and .account == $a and .connection == $c and .pool == $p and
      (.region | test("^[a-z]+[0-9]+\\z")) and .vpc == "default" and .complete == true and
      (.reservations | type == "array" and length <= 1))' "$scope"
}

# Only this fixed public document is read, without a token, cookies, inherited environment or redirects.
# Fail closed on changed rates, a different minimum or an unrecognized pricing page.
standardPrice() {
  env -i PATH=/usr/bin:/bin curl -qfsS --proto '=https' --max-time 20 --max-filesize 2000000 \
    https://docs.digitalocean.com/products/nfs/details/pricing/ | standardPriceFromPage
}

standardPriceFromPage() {
  jq -Rse '
    gsub("<[^>]*>"; " ") | gsub("&nbsp;|[[:space:]]+"; " ") |
    gsub("&#36;|&#x24;"; "$") |
    [match("\\bStandard\\b.{0,180}?\\$([0-9]+\\.[0-9]{2})(?![0-9])\\s*(per|/)\\s*GiB\\s*(per|/)\\s*month"; "ig")
      | .captures[0].string] as $rates |
    select(($rates | unique) == ["0.15"] and
      test("Minimum share size: \\b50 GiB ?\\(Standard\\) or 500 GiB ?\\(High Performance\\)"; "i")) |
    ($rates[0] | split(".")[1] | tonumber) * 50 | select(. > 0 and . <= 750)'
}

selectProofStorage() {
  local cents plan
  proofPlan=$(reservationRecords) || return 1
  COMPUTE_CHECK_REGION=$(jq -er .region <<<"$proofPlan") || return 1
  plan=$(jq -ce --arg run "$GITHUB_RUN_ID" --arg attempt "$GITHUB_RUN_ATTEMPT" '
    . + {run:$run,attempt:$attempt}' <<<"$proofPlan") || return 1
  unset COMPUTE_CHECK_TEMPORARY
  if jq -e '.reservations == []' <<<"$plan" >/dev/null; then
    [[ $COMPUTE_PROOF_MODE == proof-temporary && $job == "$GITHUB_RUN_ID-1" ]] || return 1
    cents=$(standardPrice) || return 1
    plan=$(jq -ce --arg id "$temporaryShare" --argjson cents "$cents" '
      .temporary={id:$id,exclusive:true,monthCents:$cents}' <<<"$plan") || return 1
    COMPUTE_CHECK_TEMPORARY=$pool
  fi
  chooseStorage "$plan" || return 1
  if ! $temporary; then
    readShare
  fi
}

# Recheck under computeProof:begin. A new or withdrawn reservation stops both paths.
verifyStorageSelection() {
  local current
  current=$(reservationRecords) || return 1
  [[ $current == "$proofPlan" ]] || return 1
  if $temporary; then
    [[ $share == "$temporaryShare" && $COMPUTE_PROOF_MODE == proof-temporary ]] || return 1
  else
    readShare
  fi
}

#!/usr/bin/env bash
record() {
  printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" | tee -a "$GITHUB_STEP_SUMMARY"
}

# A signed job identifies reservations. Only an explicitly complete, empty set permits the temporary path.
chooseStorage() {
  local plan selected name
  allocationArmed=false
  temporary=false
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
        (.id | test("^jive-compute-test/[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?\\z")) and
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

# Enumerate the entire set this repository could mount. A grant is never evidence of exclusivity.
mountableIds() {
  verifyProofAttachment || return 1
  convex --component computeDigitalOcean --inline-query "
    const id = ctx.db.normalizeId('connections','${connection#*:}')
    const row = id && await ctx.db.get(id)
    if (!row || row.account.id !== '$COMPUTE_CHECK_ACCOUNT') return null
    const held = await ctx.db.query('grants').withIndex('by_connection_and_holder',
      q => q.eq('connection',id).eq('holder','$holder')).collect()
    const mounts = held.filter(g => g.organization === (row.shared ? 'jive-sh' : undefined) &&
      g.resourceType === 'filesystem' && g.permission === 'mount')
    if (mounts.some(g => g.names !== 'resource' || g.immutableId !== undefined)) return null
    return mounts.map(g => g.instance)" |
    jq -cse 'select(length == 1) | .[0] |
      select(type == "array" and length > 0 and all(.[];
        type == "string" and test("^jive-compute-test/[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?\\z"))) | unique'
}

# Another mountable ID or a declared share prevents assuming there are no eligible reservations.
# Signed main records the rights the provider cannot prove (exclusive use and default VPC).
reservationRecords() {
  local ids=$1 scope=ci/compute-reservations.json records
  if [[ -e $scope || -L $scope ]]; then
    [[ -f $scope && ! -L $scope ]] || return 1
    records=$(jq -cse --argjson ids "$ids" --arg c "$connection" --arg p "$pool" --arg a "$COMPUTE_CHECK_ACCOUNT" \
      --arg r "$COMPUTE_CHECK_REGION" --arg runShare "$pool/compute-check-$job" '
      select(length == 1) | .[0] |
      select(.organization == "jive-sh" and .account == $a and .connection == $c and .pool == $p and
        .region == $r and .vpc == "default" and .complete == true) |
      .reservations | select(type == "array" and (length == 0 or
        (length == 1 and .[0].exclusive == true and .[0].id != $runShare and
          ($ids - [$runShare]) == [.[0].id])))' "$scope") || return 1
    if [[ $records != '[]' ]]; then printf '%s\n' "$records"; return; fi
  fi
  # An eligible reservation must have an exact mount grant. Prove the only such grant is this run's.
  jq -e --arg id "$pool/compute-check-$job" '. == [$id]' <<<"$ids" >/dev/null || return 1
  jq -e '.jive.organization | all((.resources[], .namedResources[]);
    (.provider != "compute" or (.type != "filesystem" and .type != "volume")) and
    (.workflow != "computeMountCheck" or .resource != "inputs"))' package.json >/dev/null || return 1
  printf '[]\n'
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
  local reservations cents plan
  proofMountIds=$(mountableIds) || return 1
  reservations=$(reservationRecords "$proofMountIds") || return 1
  plan=$(jq -cn --arg c "$connection" --arg p "$pool" --arg a "$COMPUTE_CHECK_ACCOUNT" --arg r "$COMPUTE_CHECK_REGION" \
    --arg run "$GITHUB_RUN_ID" --arg attempt "$GITHUB_RUN_ATTEMPT" --argjson records "$reservations" '
    {organization:"jive-sh",account:$a,connection:$c,pool:$p,region:$r,vpc:"default",complete:true,
     run:$run,attempt:$attempt,reservations:$records}') || return 1
  unset COMPUTE_CHECK_TEMPORARY
  if [[ $reservations == '[]' ]]; then
    [[ $COMPUTE_PROOF_MODE == proof-temporary && $job == "$GITHUB_RUN_ID-1" ]] || return 1
    cents=$(standardPrice) || return 1
    plan=$(jq -ce --arg id "$pool/compute-check-$job" --argjson cents "$cents" '
      .temporary={id:$id,exclusive:true,monthCents:$cents}' <<<"$plan") || return 1
    COMPUTE_CHECK_TEMPORARY=$pool
  fi
  chooseStorage "$plan"
}

# Recheck under computeProof:begin. A new or withdrawn reservation stops both paths.
verifyStorageSelection() {
  local current
  current=$(mountableIds) || return 1
  [[ $current == "$proofMountIds" ]] || return 1
  if $temporary; then
    [[ $share == "$pool/compute-check-$job" && $COMPUTE_PROOF_MODE == proof-temporary ]] || return 1
    jq -e --arg id "$share" '. == [$id]' <<<"$current" >/dev/null
  else
    readShare
  fi
}

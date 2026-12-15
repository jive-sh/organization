#!/usr/bin/env bash
# Post-deployment readback. Output only aggregate counts and booleans from the authenticated deployment.
source ci/compute-ci.sh
[[ ${COMPUTE_CHECK_ACCOUNT:-} =~ ^[a-zA-Z0-9-]{1,80}$ ]] || exit 1
# The proof-only installation can enable the input later. Both workflow holders already have a pool.
for workflow in computeCheck computeMountCheck; do
  convex workflows:resourceRequirements "$(jq -cn --arg workflow "$workflow" '{workflow:$workflow}')" |
    jq -e --arg w "$workflow" --arg c "$connection" --arg p "$pool" '
      [.[] | select(.name == "machines" and .provider == "compute" and .type == "worker" and
        .permissions == ["run"] and .status == "bound" and .binding.instance == $p and .binding.connection == $c)] as $workers |
      ($workers | length) == 1 and
      (if $w == "computeCheck" then length == 1 else
        length == 2 and any(.[]; .name == "inputs" and .provider == "compute" and .type == "filesystem" and
        .permissions == ["mount"] and .status == "unbound") end)' >/dev/null
done
app=$(convex computeLauncher:releaseReadback '{}')
roster=$(convex --component computeDigitalOcean connection:forOrganization '{"organization":"jive-sh"}')
grants=$(readComputeTable grants --component computeDigitalOcean)
provider=$(jq -nce --arg id "${connection#*:}" --arg account "$COMPUTE_CHECK_ACCOUNT" \
  --arg pool "$pool" --argjson roster "$roster" --argjson grants "$grants" '
  [$roster[] | select(.connection == $id and .account.id == $account)] |
  select(length == 1) | .[0] |
  [.resources[] | select(.provider == "compute")] as $selected |
  [$grants[] | select(.connection == $id)] as $held |
  {
    legacyGrants: ([$held[] | select(.resourceType == "volume")] | length),
    legacySelections: ([$selected[] | select(.resourceType == "volume")] | length),
    filesystemGrants: ([$held[] | select(.resourceType == "filesystem")] | length),
    filesystemSelections: ([$selected[] | select(.resourceType == "filesystem")] | length),
    repositoryPoolRun: any($held[]; (.organization == null or .organization == "jive-sh") and
      .holder == "repository:1477074706" and .resourceType == "worker" and
      .instance == $pool and .permission == "run" and .names == "createdIn"),
    repositoryTestMounts: ([$held[] | select((.organization == null or .organization == "jive-sh") and
      .holder == "repository:1477074706" and
      .resourceType == "filesystem" and .permission == "mount" and (.instance | startswith($pool + "/")))] | length)
  }')
jq -en --argjson app "$app" --argjson provider "$provider" '
  {application:$app,connector:$provider},
  ($app.active and $app.scheduled and $app.preparations > 0 and $app.legacyBindings == 0 and
    $app.filesystemBindings == 0 and $app.workerBindings == 1 and
    $provider.legacyGrants == 0 and $provider.legacySelections == 0 and $provider.filesystemSelections == 1)' |
  jq -ce 'if type == "boolean" then select(.) else . end'

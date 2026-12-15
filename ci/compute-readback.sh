#!/usr/bin/env bash
# Post-deployment readback. Output only aggregate counts and booleans from the authenticated deployment.
source ci/compute-ci.sh
[[ ${COMPUTE_CHECK_ACCOUNT:-} =~ ^[a-zA-Z0-9-]{1,80}$ ]] || exit 1
# Read bindings and declarations without querying resource-use history for each machine step.
bindings=$(readComputeTable resourceBindings)
for workflow in computeCheck computeMountCheck; do
  convex workflows:workflow "$(jq -cn --arg workflow "$workflow" '{workflow:$workflow}')" |
    jq -e --arg w "$workflow" --arg c "$connection" --arg p "$pool" --argjson bindings "$bindings" '
      [$bindings[] | select(.workflow == $w) |
        {resource,connection,instance,provider,type}] ==
        [{resource:"machines",connection:$c,instance:$p,provider:"compute",type:"worker"}] and
      .graph.resources == (
        {machines:{provider:"compute",type:"worker",permissions:["run"]}} +
        (if $w == "computeMountCheck" then
          {inputs:{provider:"compute",type:"filesystem",permissions:["mount"]}}
         else {} end)
      )' >/dev/null
done
unset bindings
app=$(convex computeLauncher:releaseReadback '{}')
if jq -e '.scheduled == false' <<<"$app" >/dev/null; then
  schedule=$(readComputeTable computeSchedules | jq -ce '
    [.[] | select(.module == "computeLauncher")] | select(length == 1) | .[0] |
    {job,generation} | select(all(.[]; type == "string" and length > 0))')
  observation=$(convexCli data _scheduled_functions --limit 100 --format jsonArray |
    jq -sce --argjson schedule "$schedule" '
      if length == 0 then [] else select(length == 1 and (.[0] | type == "array")) | .[0] end' |
    jq -ce --argjson schedule "$schedule" -f ci/compute-wake.jq)
  app=$(jq -ce --argjson observed "$observation" '
    .scheduled = $observed.verified | .schedulerReadback = $observed' <<<"$app")
fi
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

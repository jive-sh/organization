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
# The launcher's readback, and, when it doesn't say the wake is scheduled, the scheduler row and the job it names. These
# are three reads, and the wake replaces its job each minute: a row read just before the wake ran names the job that has
# just succeeded, while its successor is already pending.
readApp() {
  local app schedule observation
  app=$(convex computeLauncher:releaseReadback '{}') || return 1
  if jq -e '.scheduled == false' <<<"$app" >/dev/null; then
    schedule=$(readComputeTable computeSchedules | jq -ce '
      [.[] | select(.module == "computeLauncher")] | select(length == 1) | .[0] |
      {job,generation} | select(all(.[]; type == "string" and length > 0))') || return 1
    observation=$(convexCli data _scheduled_functions --limit 100 --format jsonArray |
      jq -sce --argjson schedule "$schedule" '
        if length == 0 then [] else select(length == 1 and (.[0] | type == "array")) | .[0] end' |
      jq -ce --argjson schedule "$schedule" -f ci/compute-wake.jq) || return 1
    app=$(jq -ce --argjson observed "$observation" '
      .scheduled = $observed.verified | .schedulerReadback = $observed' <<<"$app") || return 1
  fi
  printf '%s\n' "$app"
}
# A job that has already succeeded was replaced as the reads went on: read all three again, at most 3 times. Any other
# state of the job (failed, canceled, absent, or another name or generation) fails at once.
app=$(readApp)
for reread in 1 2 3; do
  jq -e '.scheduled == false and .schedulerReadback.state == "success" and .schedulerReadback.nameMatches and
    .schedulerReadback.generationMatches' <<<"$app" >/dev/null || break
  app=$(readApp)
done
unset reread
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
